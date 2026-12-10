/*
 * =====================================================================================================
 * services/qr-decoder.service.ts  |  PEMBACA KODE QR DARI GAMBAR POSTER LOWONGAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Poster lowongan di media sosial sering memuat kode QR yang menuju halaman lamaran asli. File ini membaca kode QR dari gambar poster tanpa menambah dependensi npm
 *   (tidak memakai pustaka seperti jsQR). Isinya berupa implementasi dekoder QR sendiri dalam dua lapis:
 *   (1) PNG: didekode langsung di Node.js (node:zlib) menjadi piksel RGBA, lalu dipindai oleh dekoder QR murni (pencarian pola penanda sudut, pembacaan modul, koreksi galat Reed-Solomon);
 *   (2) JPEG dan WebP: piksel dibaca lewat kanvas Chromium (Playwright), lalu dimasukkan ke dekoder QR yang sama. Bila Chromium tidak tersedia, hasilnya kosong tanpa melempar galat.
 *   Hasil akhirnya hanya URL http(s) publik; URL ke alamat internal atau skema berbahaya (misalnya javascript:) ditaruh di daftar rejectedUrls.
 *
 * POSISI DI ALUR APPLIFY
 *   Route yang memakai file ini: api/routes/jobs.ts, POST /api/jobs/off-portal/parse (lamaran dari poster di luar portal). Route memanggil decodeQrUrlsFromImage bersamaan dengan OCR poster
 *   (services/poster-ocr.service.ts) lewat Promise.all. Galat pembacaan QR ditangkap route sehingga tidak menjatuhkan permintaan. File ini memanggil services/apply-channel.ts
 *   (extractUrlsFromText, isPublicHttpUrl) dan mcp/shared/browser.ts (chromiumLaunchOptions); tipe PosterImageMime diimpor dari services/poster-ocr.service.ts.
 *   Tes: tests/poster-ocr-qr.test.ts dan tests/off-portal-gel3-hardening.test.ts (batas dimensi, anggaran waktu, gambar buatan).
 *
 * ANALOGI LARAVEL
 *   Mirip Service yang membungkus paket pembaca barcode (misalnya khanamiryan/qrcode-detector-decoder), tetapi di sini dekodernya ditulis sendiri. Bagian Chromium mirip memanggil proses
 *   eksternal lewat Symfony Process dengan antrean terbatas supaya server tidak kewalahan.
 *
 * DAFTAR ISI
 *   1. decodePngRgba()                         dekoder PNG murni (filter PNG, palet, kanal)
 *   2. GF_EXP, GF_LOG, gfMul(), gfInv(), rsCorrectBlock()   aritmetika GF(256) dan koreksi galat Reed-Solomon
 *   3. QR_EC_TABLE, ALIGNMENT_CENTERS, format info, mask, buildFunctionMask(), decodeDataBitstream(), decodeQrMatrix()   tabel dan pembacaan matriks QR
 *   4. matchesFinderRatio(), verifyVerticalFinder(), binarizeRegion(), findFinderCenters(), tryDecodeFromThreeFinders(), decodeQrStringsFromRgba()   pencarian dan pengambilan sampel
 *   5. withQrBrowserSlot(), peekImageDimensions(), isBrowserDecodableSize(), decodeNonPngViaChromium()   cadangan Chromium untuk JPEG dan WebP
 *   6. extractQrUrlsFromStrings(), decodeQrUrlsFromImage()   penyaring URL dan pintu masuk utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa dekoder QR ditulis sendiri, bukan memakai pustaka?
 *   J: Menurut komentar sumber, supaya tidak ada dependensi npm tambahan. Konsekuensinya dekoder ini terbatas: QR versi 1 sampai 10, mode angka/alfanumerik/byte, tanpa koreksi perspektif.
 *      (Alasan lain di luar yang tertulis di komentar sumber adalah dugaan.)
 *   T: Bagaimana sistem mencegah gambar buatan membebani server?
 *   J: Ada beberapa batas: dimensi PNG maksimal 4096 piksel dan hasil dekompresi maksimal 64 MiB (melindungi dari zip bomb), kandidat penanda sudut maksimal 64, anggaran waktu pemindaian 1 detik,
 *      Chromium hanya 1 proses sekaligus dengan antrean tunggu 2, waktu tunggu Chromium 20 detik, dan gambar JPEG/WebP di atas 12.000 piksel per sisi atau 50 juta piksel tidak dibuka.
 *   T: Apa fungsi Reed-Solomon?
 *   J: Kode QR menambahkan byte pemulih pada data. Dengan byte itu dekoder bisa memperbaiki sejumlah byte yang rusak (maksimal setengah dari jumlah byte pemulih per blok), jadi QR yang agak buram masih terbaca.
 *   T: Bagaimana QR berbahaya ditangani?
 *   J: Isi QR disaring extractQrUrlsFromStrings: hanya URL yang lolos isPublicHttpUrl yang dipakai; alamat internal (misalnya localhost atau jaringan privat) dan skema non-http dicatat di rejectedUrls.
 */
// node:zlib = modul kompresi bawaan Node.js. Dipakai inflateSync untuk membuka data PNG (PNG menyimpan piksel terkompresi deflate).
import zlib from 'node:zlib'
// apply-channel.ts: extractUrlsFromText (mengambil URL dari teks bebas) dan isPublicHttpUrl (true hanya untuk http/https ke alamat publik, bukan alamat internal).
import { extractUrlsFromText, isPublicHttpUrl } from './apply-channel.js'
// Opsi peluncuran Chromium yang dipakai bersama seluruh bagian backend (jalur browser, argumen sandbox, dan sebagainya).
import { chromiumLaunchOptions } from '../mcp/shared/browser.js'
// PosterImageMime = tipe teks tetap untuk jenis gambar poster yang diterima ('image/png', 'image/jpeg', 'image/webp'). `import type` = hanya tipe, hilang saat kompilasi.
import type { PosterImageMime } from './poster-ocr.service.js'

/**
 * Decoder QR deterministik tanpa dependensi npm tambahan (26 November 2026).
 *
 * Arsitektur dua lapis:
 *   1. PNG: didekode langsung di Node.js memakai `node:zlib` (`decodePngRgba`) lalu dipindai oleh
 *      decoder QR murni ISO/IEC 18004 (Version 1–10, EC L/M/Q/H, koreksi galat Reed-Solomon GF(256),
 *      semua 8 pola mask, mode Byte/Alphanumeric/Numeric, dukungan pemindaian kuadran poster).
 *   2. JPEG / WebP: menggunakan kanvas Chromium (Playwright yang sudah terpasang di backend/Dockerfile,
 *      dibatasi 1 slot konkurensi & ditutup di finally) untuk membaca piksel RGBA lalu masuk ke decoder
 *      QR yang sama. Bila Chromium tidak tersedia, mengembalikan hasil kosong tanpa melempar galat.
 */

// MAX_QR_IMAGE_DIMENSION = sisi terpanjang PNG yang mau didekode (4096 piksel). MAX_INFLATED_BYTES = batas keluaran dekompresi (64 MiB) agar file PNG kecil yang
// menggembung sangat besar saat dibuka (zip bomb) ditolak. Kalau diubah: batas yang lebih besar menambah pemakaian memori per permintaan.
export const MAX_QR_IMAGE_DIMENSION = 4096
const MAX_INFLATED_BYTES = 64 * 1024 * 1024

// Gambar mentah: lebar, tinggi, dan data piksel berurutan 4 byte per piksel (merah, hijau, biru, alfa), baris demi baris.
export interface RgbaImage {
  width: number
  height: number
  data: Uint8Array
}

// ============================================================================
// 1. Pure-TS PNG RGBA Decoder (8-bit non-interlaced: Gray, RGB, Palette, GA, RGBA)
// ============================================================================

/**
 * Prediktor Paeth dari spesifikasi PNG (filter jenis 4): dari tiga tetangga (a = kiri, b = atas, c = kiri-atas) pilih yang paling dekat dengan perkiraan p = a + b - c.
 * Urutan seri: a, lalu b, lalu c.
 */
function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Mengubah berkas PNG menjadi gambar RGBA mentah.
 * Parameter: buf (isi berkas PNG). Nilai kembali: RgbaImage, atau null bila bukan PNG yang didukung.
 * Yang didukung: kedalaman 8 bit, tanpa interlace, jenis warna abu-abu, RGB, palet, abu-abu+alfa, dan RGBA. Selain itu (misalnya 16 bit atau interlaced) mengembalikan null, dan pemanggil menganggapnya "tidak ada QR".
 * Langkah: (1) cek tanda tangan 8 byte PNG; (2) baca chunk satu per satu (IHDR = ukuran dan format, PLTE = palet, IDAT = data piksel, IEND = akhir); (3) buka kompresi data;
 * (4) balikkan filter per baris (prediksi dari piksel tetangga); (5) ubah ke RGBA.
 * Catatan: CRC tiap chunk tidak diperiksa (kode hanya melompatinya), dan palet bertransparansi (chunk tRNS) tidak dibaca sehingga alfa palet selalu 255.
 */
export function decodePngRgba(buf: Buffer): RgbaImage | null {
  // 33 byte = 8 byte tanda tangan + chunk IHDR (12 byte bingkai + 13 byte data); lebih pendek dari itu pasti bukan PNG utuh. Delapan byte berikutnya adalah tanda tangan PNG baku
  // (0x89, "PNG", CR, LF, 0x1A, LF); bila berbeda, bukan PNG.
  if (buf.length < 33) return null
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null
  }

  // Variabel yang diisi dari chunk IHDR. colorType -1 = belum terbaca. idatChunks menampung potongan data piksel (PNG boleh memecah data dalam banyak chunk IDAT).
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = 0
  let palette: Buffer | null = null
  const idatChunks: Buffer[] = []

  // Setiap chunk PNG: 4 byte panjang (big-endian), 4 byte jenis (ASCII), data, 4 byte CRC. Penelusuran mulai setelah 8 byte tanda tangan, selama sisa byte cukup untuk satu bingkai chunk (12 byte).
  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    // Chunk menjorok keluar dari berkas (panjang di header lebih besar dari sisa berkas) -> berkas rusak atau dipalsukan.
    if (dataEnd + 4 > buf.length) return null

    // IHDR memuat: lebar, tinggi, kedalaman bit, jenis warna, metode kompresi, metode filter, interlace. Hanya dipakai bila dimensi positif dan tidak melebihi MAX_QR_IMAGE_DIMENSION,
    // kompresi dan filter bernilai 0 (satu-satunya nilai di spesifikasi), tanpa interlace, dan 8 bit per kanal.
    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      bitDepth = buf[dataStart + 8]
      colorType = buf[dataStart + 9]
      const compression = buf[dataStart + 10]
      const filter = buf[dataStart + 11]
      interlace = buf[dataStart + 12]
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_QR_IMAGE_DIMENSION ||
        height > MAX_QR_IMAGE_DIMENSION ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0 ||
        bitDepth !== 8
      ) {
        return null
      }
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataEnd)
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    // Lompat ke chunk berikutnya: akhir data ditambah 4 byte CRC (tidak diverifikasi).
    offset = dataEnd + 4
  }

  if (width === 0 || height === 0 || idatChunks.length === 0) return null

  // Jumlah kanal per piksel menurut jenis warna PNG: 0 abu-abu = 1, 2 RGB = 3, 3 palet = 1 (indeks ke palet), 4 abu-abu+alfa = 2, 6 RGBA = 4. Jenis lain -> 0 -> ditolak. Jenis palet wajib punya chunk PLTE.
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0
  if (channels === 0) return null
  if (colorType === 3 && !palette) return null

  // inflateSync membuka kompresi deflate secara sinkron. maxOutputLength membatasi hasil (MAX_INFLATED_BYTES) sehingga zip bomb melempar galat dan fungsi mengembalikan null.
  let inflated: Buffer
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_INFLATED_BYTES })
  } catch {
    return null
  }

  // stride = byte per baris tanpa byte filter. Setiap baris di data terbuka diawali 1 byte jenis filter, jadi data minimal berukuran tinggi x (stride + 1).
  const stride = width * channels
  if (inflated.length < height * (stride + 1)) return null

  // Pembalikan filter PNG per byte. Untuk tiap byte: a = byte di kiri (satu piksel sebelumnya, jaraknya bpp byte), b = byte di atas, c = byte kiri-atas; di luar gambar bernilai 0.
  // Filter 0 = tanpa filter, 1 = Sub (tambah a), 2 = Up (tambah b), 3 = Average (tambah rata-rata a dan b, `>> 1` = bagi dua dibulatkan ke bawah), 4 = Paeth (tambah prediktor Paeth).
  // `& 0xff` menjaga hasil tetap satu byte (menyambung dari 255 ke 0). Jenis filter lain -> null. Karena kedalaman selalu 8 bit, jarak ke piksel sebelumnya sama dengan jumlah kanal (bpp).
  const recon = new Uint8Array(height * stride)
  const bpp = channels
  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (stride + 1)]
    const srcOff = y * (stride + 1) + 1
    const dstOff = y * stride
    for (let x = 0; x < stride; x++) {
      const raw = inflated[srcOff + x]
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0
      const b = y > 0 ? recon[dstOff - stride + x] : 0
      const c = x >= bpp && y > 0 ? recon[dstOff - stride + x - bpp] : 0
      let val = raw
      if (filterType === 1) val = (raw + a) & 0xff
      else if (filterType === 2) val = (raw + b) & 0xff
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 0xff
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 0xff
      else if (filterType !== 0) return null
      recon[dstOff + x] = val
    }
  }

  // Ubah ke RGBA: i = nomor piksel, p = posisi tulis di rgba (4 byte per piksel). RGBA disalin langsung; RGB diberi alfa 255; abu-abu disalin ke tiga kanal warna dengan alfa 255;
  // abu-abu+alfa memakai kanal kedua sebagai alfa; palet mencari tiga byte warna di palet (nilai kosong dianggap 0).
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colorType === 6) {
      rgba[p] = recon[p]
      rgba[p + 1] = recon[p + 1]
      rgba[p + 2] = recon[p + 2]
      rgba[p + 3] = recon[p + 3]
    } else if (colorType === 2) {
      const s = i * 3
      rgba[p] = recon[s]
      rgba[p + 1] = recon[s + 1]
      rgba[p + 2] = recon[s + 2]
      rgba[p + 3] = 255
    } else if (colorType === 0) {
      const g = recon[i]
      rgba[p] = g
      rgba[p + 1] = g
      rgba[p + 2] = g
      rgba[p + 3] = 255
    } else if (colorType === 4) {
      const g = recon[i * 2]
      rgba[p] = g
      rgba[p + 1] = g
      rgba[p + 2] = g
      rgba[p + 3] = recon[i * 2 + 1]
    } else if (colorType === 3 && palette) {
      const idx = recon[i] * 3
      rgba[p] = palette[idx] ?? 0
      rgba[p + 1] = palette[idx + 1] ?? 0
      rgba[p + 2] = palette[idx + 2] ?? 0
      rgba[p + 3] = 255
    }
  }

  return { width, height, data: rgba }
}

// ============================================================================
// 2. GF(256) Reed-Solomon Error Correction (primitive polynomial 0x11d)
// ============================================================================

// GF(256) = medan hingga berisi 256 elemen (satu byte). Penjumlahan dan pengurangan sama dengan XOR. Perkalian dipercepat dengan tabel eksponen (GF_EXP) dan logaritma (GF_LOG)
// terhadap elemen primitif 2 dan polinomial primitif 0x11d (x^8 + x^4 + x^3 + x^2 + 1), polinomial yang dipakai standar QR. GF_EXP berukuran 512 (dua kali putaran) supaya penjumlahan dua log
// tidak perlu dimodulo 255. Blok kurung kurawal yang berdiri sendiri di bawah hanya membatasi cakupan variabel x dan i saat tabel diisi.
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

/**
 * Perkalian di GF(256): nol bila salah satunya nol, selain itu GF_EXP[log a + log b].
 */
function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

/**
 * Kebalikan perkalian di GF(256): a x gfInv(a) = 1. Untuk a = 0 tidak ada kebalikan; fungsi mengembalikan 0 (pemanggil menolak pembagi nol sendiri).
 */
function gfInv(a: number): number {
  if (a === 0) return 0
  return GF_EXP[255 - GF_LOG[a]]
}

/**
 * Memperbaiki satu blok kode Reed-Solomon.
 * Parameter: codewords (byte data diikuti byte pemulih), ecCount (jumlah byte pemulih). Nilai kembali: byte data yang sudah benar (tanpa byte pemulih), atau null bila tidak bisa diperbaiki.
 * Langkah: (1) hitung sindrom (nilai polinomial pesan di titik-titik alfa pangkat 0..ecCount-1); semua nol berarti tidak ada galat; (2) Berlekamp-Massey mencari polinomial lokasi galat;
 * (3) pencarian Chien menemukan posisi byte yang salah; (4) rumus Forney menghitung nilai koreksi; (5) periksa ulang sindrom nol.
 * Batas: jumlah galat paling banyak setengah dari ecCount. Lebih dari itu atau hasil periksa ulang gagal -> null. Uraian matematisnya mengikuti literatur Reed-Solomon dan ISO/IEC 18004; kode ini tidak perlu dihafal.
 */
function rsCorrectBlock(codewords: Uint8Array, ecCount: number): Uint8Array | null {
  const n = codewords.length
  const dataLen = n - ecCount
  if (dataLen <= 0) return null

  const msg = new Uint8Array(codewords)
  // Sindrom ke-i = polinomial pesan dievaluasi di alfa pangkat i dengan cara Horner (setiap langkah: hasil dikali alfa^i lalu XOR byte berikutnya). Pesan tanpa galat memberi semua sindrom 0.
  const syndromes = new Uint8Array(ecCount)
  let hasError = false
  for (let i = 0; i < ecCount; i++) {
    let evalVal = 0
    for (let j = 0; j < n; j++) {
      evalVal = gfMul(evalVal, GF_EXP[i]) ^ msg[j]
    }
    syndromes[i] = evalVal
    if (evalVal !== 0) hasError = true
  }
  if (!hasError) return msg.subarray(0, dataLen)

  // Berlekamp-Massey membangun polinomial lokasi galat errLoc secara bertahap dari sindrom. delta = selisih prediksi; bila bukan nol, polinomial diperbarui.
  // Berlekamp-Massey algorithm
  let errLoc = [1]
  let oldLoc = [1]
  for (let i = 0; i < ecCount; i++) {
    let delta = syndromes[i]
    for (let j = 1; j < errLoc.length; j++) {
      delta ^= gfMul(errLoc[errLoc.length - 1 - j], syndromes[i - j])
    }
    oldLoc.push(0)
    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = oldLoc.map((c) => gfMul(c, delta))
        oldLoc = errLoc.map((c) => gfMul(c, gfInv(delta)))
        errLoc = newLoc
      }
      const scale = delta
      const diff = errLoc.length - oldLoc.length
      for (let j = 0; j < oldLoc.length; j++) {
        errLoc[j + diff] ^= gfMul(oldLoc[j], scale)
      }
    }
  }
  while (errLoc.length > 0 && errLoc[0] === 0) errLoc.shift()
  const errCount = errLoc.length - 1
  // Derajat polinomial = jumlah galat. Nol atau terlalu banyak (lebih dari setengah ecCount) -> tidak bisa diperbaiki.
  if (errCount <= 0 || errCount * 2 > ecCount) return null

  // Chien search = coba setiap posisi byte; posisi yang membuat polinomial lokasi bernilai nol adalah posisi galat. Jumlah akar harus sama dengan jumlah galat, kalau tidak -> null.
  // Chien search: find error powers p in 0..n-1 where Lambda(alpha^-p) = 0
  const revLoc = [...errLoc].reverse() // revLoc[0] = 1 (constant term)
  const errPowers: number[] = []
  for (let power = 0; power < n; power++) {
    const xInv = GF_EXP[(255 - power) % 255]
    let acc = 0
    let xPow = 1
    for (let j = 0; j < revLoc.length; j++) {
      acc ^= gfMul(revLoc[j], xPow)
      xPow = gfMul(xPow, xInv)
    }
    if (acc === 0) errPowers.push(power)
  }
  if (errPowers.length !== errCount) return null

  // Forney = menghitung besar galat di tiap posisi dari polinomial omega (sindrom x polinomial lokasi) dan turunan formal polinomial lokasi. Besar galat di-XOR ke byte yang salah.
  // Forney algorithm: Omega(z) = S(z) * Lambda(z) mod z^ecCount; for b=0, e = X * Omega(X^-1) / Lambda'(X^-1)
  const omega = new Uint8Array(ecCount)
  for (let i = 0; i < ecCount; i++) {
    let sum = 0
    for (let j = 0; j < revLoc.length && j <= i; j++) {
      sum ^= gfMul(revLoc[j], syndromes[i - j])
    }
    omega[i] = sum
  }

  for (const power of errPowers) {
    const pos = n - 1 - power
    const xVal = GF_EXP[power % 255]
    const xInv = GF_EXP[(255 - power) % 255]
    // Evaluate Omega(xInv)
    let num = 0
    let xPow = 1
    for (let i = 0; i < ecCount; i++) {
      num ^= gfMul(omega[i], xPow)
      xPow = gfMul(xPow, xInv)
    }
    // Formal derivative Lambda'(xInv) in GF(2^8): odd terms revLoc[1] + revLoc[3]*xInv^2 + ...
    let den = 0
    let xOdd = 1
    const xInv2 = gfMul(xInv, xInv)
    for (let i = 1; i < revLoc.length; i += 2) {
      den ^= gfMul(revLoc[i], xOdd)
      xOdd = gfMul(xOdd, xInv2)
    }
    if (den === 0) return null
    const mag = gfMul(xVal, gfMul(num, gfInv(den)))
    msg[pos] ^= mag
  }

  // Pemeriksaan akhir: setelah dikoreksi semua sindrom harus nol. Bila tidak, perbaikan dianggap gagal (mencegah hasil palsu dari blok yang terlalu rusak).
  // Re-verify syndromes = 0
  for (let i = 0; i < ecCount; i++) {
    let evalVal = 0
    for (let j = 0; j < n; j++) {
      evalVal = gfMul(evalVal, GF_EXP[i]) ^ msg[j]
    }
    if (evalVal !== 0) return null
  }
  return msg.subarray(0, dataLen)
}

// ============================================================================
// 3. QR Tables (Versions 1..10, EC levels: 0=M, 1=L, 2=H, 3=Q per format bits)
// ============================================================================

// Spesifikasi koreksi galat satu tingkat: ecPerBlock = byte pemulih per blok; blocks = daftar [jumlah blok, byte data per blok]. Versi besar memecah data jadi beberapa blok yang bisa berbeda ukuran.
interface EcSpec {
  ecPerBlock: number
  blocks: Array<[count: number, dataCodewords: number]>
}

// Tabel dari standar QR (ISO/IEC 18004) versi 1 sampai 10. Kunci luar = versi, kunci dalam = kode tingkat koreksi dari informasi format (0 = M, 1 = L, 2 = H, 3 = Q).
// Contoh pemeriksaan: versi 1 tingkat L = 7 byte pemulih + 19 byte data = 26 byte total, sesuai standar.
// Keyed by version (1..10), then format EC bits (1=L, 0=M, 3=Q, 2=H)
const QR_EC_TABLE: Record<number, Record<number, EcSpec>> = {
  1: {
    1: { ecPerBlock: 7, blocks: [[1, 19]] },
    0: { ecPerBlock: 10, blocks: [[1, 16]] },
    3: { ecPerBlock: 13, blocks: [[1, 13]] },
    2: { ecPerBlock: 17, blocks: [[1, 9]] },
  },
  2: {
    1: { ecPerBlock: 10, blocks: [[1, 34]] },
    0: { ecPerBlock: 16, blocks: [[1, 28]] },
    3: { ecPerBlock: 22, blocks: [[1, 22]] },
    2: { ecPerBlock: 28, blocks: [[1, 16]] },
  },
  3: {
    1: { ecPerBlock: 15, blocks: [[1, 55]] },
    0: { ecPerBlock: 26, blocks: [[1, 44]] },
    3: { ecPerBlock: 18, blocks: [[2, 17]] },
    2: { ecPerBlock: 22, blocks: [[2, 13]] },
  },
  4: {
    1: { ecPerBlock: 20, blocks: [[1, 80]] },
    0: { ecPerBlock: 18, blocks: [[2, 32]] },
    3: { ecPerBlock: 26, blocks: [[2, 24]] },
    2: { ecPerBlock: 16, blocks: [[4, 9]] },
  },
  5: {
    1: { ecPerBlock: 26, blocks: [[1, 108]] },
    0: { ecPerBlock: 24, blocks: [[2, 43]] },
    3: { ecPerBlock: 18, blocks: [[2, 15], [2, 16]] },
    2: { ecPerBlock: 22, blocks: [[2, 11], [2, 12]] },
  },
  6: {
    1: { ecPerBlock: 18, blocks: [[2, 68]] },
    0: { ecPerBlock: 16, blocks: [[4, 27]] },
    3: { ecPerBlock: 24, blocks: [[4, 19]] },
    2: { ecPerBlock: 28, blocks: [[4, 15]] },
  },
  7: {
    1: { ecPerBlock: 20, blocks: [[2, 78]] },
    0: { ecPerBlock: 18, blocks: [[4, 31]] },
    3: { ecPerBlock: 18, blocks: [[2, 14], [4, 15]] },
    2: { ecPerBlock: 26, blocks: [[4, 13], [1, 14]] },
  },
  8: {
    1: { ecPerBlock: 24, blocks: [[2, 97]] },
    0: { ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },
    3: { ecPerBlock: 22, blocks: [[4, 18], [2, 19]] },
    2: { ecPerBlock: 26, blocks: [[4, 14], [2, 15]] },
  },
  9: {
    1: { ecPerBlock: 30, blocks: [[2, 116]] },
    0: { ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },
    3: { ecPerBlock: 20, blocks: [[4, 16], [4, 17]] },
    2: { ecPerBlock: 24, blocks: [[4, 12], [4, 13]] },
  },
  10: {
    1: { ecPerBlock: 18, blocks: [[2, 68], [2, 69]] },
    0: { ecPerBlock: 26, blocks: [[4, 43], [1, 44]] },
    3: { ecPerBlock: 24, blocks: [[6, 19], [2, 20]] },
    2: { ecPerBlock: 28, blocks: [[6, 15], [2, 16]] },
  },
}

// Koordinat pusat pola penyelaras (alignment pattern) per versi; baris dan kolom dari daftar ini saling disilangkan. Versi 1 tidak punya. Dipakai buildFunctionMask untuk melewati modul bukan-data.
const ALIGNMENT_CENTERS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

// Informasi format = 5 bit data (2 bit tingkat koreksi + 3 bit mask) + 10 bit pemeriksa BCH, lalu di-XOR dengan 0x5412 agar tidak pernah semua nol. Tabel ini dihitung sekali untuk semua 32 kemungkinan.
// 32 valid 15-bit format strings (already XORed with 0x5412), indexed by 5-bit data (ec<<3 | mask)
const FORMAT_MASK = 0x5412
const VALID_FORMAT_CODES: number[] = Array.from({ length: 32 }, (_, data) => {
  // Pembagian polinomial BCH(15,5) dengan pembangkit 0x537: geser data 10 bit ke kiri, lalu untuk bit 14 sampai 10 yang bernilai 1, XOR dengan pembangkit yang digeser. Sisanya menjadi 10 bit pemeriksa.
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ FORMAT_MASK
})

/**
 * Menghitung jumlah bit bernilai 1 pada 15 bit terendah (jarak Hamming bila dipakai setelah XOR). `v &= v - 1` menghapus satu bit 1 tiap putaran.
 */
function popcount15(n: number): number {
  let c = 0
  let v = n & 0x7fff
  while (v) {
    v &= v - 1
    c++
  }
  return c
}

/**
 * Membaca informasi format (tingkat koreksi dan mask) dari dua salinan 15 bit di QR.
 * Parameter: raw1, raw2 (dua salinan). Nilai kembali: { ecBits, mask } atau null. Dicari kode valid yang paling dekat (selisih bit paling sedikit) dengan salah satu salinan; hanya yang selisihnya 3 bit atau kurang
 * diterima (bestDist mulai 4), sesuai kemampuan koreksi kode BCH ini. Index terbaik: bit atas = tingkat koreksi, 3 bit bawah = nomor mask.
 */
function decodeFormatInfo(raw1: number, raw2: number): { ecBits: number; mask: number } | null {
  let bestDist = 4
  let bestIdx = -1
  for (let i = 0; i < 32; i++) {
    const code = VALID_FORMAT_CODES[i]
    const d1 = popcount15(raw1 ^ code)
    const d2 = popcount15(raw2 ^ code)
    const d = Math.min(d1, d2)
    if (d < bestDist) {
      bestDist = d
      bestIdx = i
    }
  }
  if (bestIdx < 0) return null
  return { ecBits: (bestIdx >> 3) & 3, mask: bestIdx & 7 }
}

/**
 * Pola mask QR (8 jenis, ISO/IEC 18004). Mengembalikan true bila modul pada baris r dan kolom c harus dibalik (XOR 1) saat membuka mask. Mask dipakai penyandi QR untuk menghindari pola gelap-terang yang sulit dipindai.
 */
function applyMaskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return false
  }
}

/**
 * Menandai modul "fungsi" (penanda sudut, pemisah, area format, garis penentu waktu, pola penyelaras, info versi) yang bukan data. Nilai kembali: larik size x size berisi 1 untuk modul fungsi.
 * Modul data adalah sisanya; dekoder hanya membaca modul yang bernilai 0 di sini.
 */
function buildFunctionMask(version: number, size: number): Uint8Array {
  const fn = new Uint8Array(size * size)
  const markRect = (r0: number, c0: number, h: number, w: number) => {
    for (let r = Math.max(0, r0); r < Math.min(size, r0 + h); r++) {
      for (let c = Math.max(0, c0); c < Math.min(size, c0 + w); c++) {
        fn[r * size + c] = 1
      }
    }
  }
  // Finders + separators + format info areas
  markRect(0, 0, 9, 9)
  markRect(0, size - 8, 9, 8)
  markRect(size - 8, 0, 8, 9)
  // Timing patterns
  for (let i = 0; i < size; i++) {
    fn[6 * size + i] = 1
    fn[i * size + 6] = 1
  }
  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] ?? []
  for (const cr of centers) {
    for (const cc of centers) {
      // Pola penyelaras yang bertabrakan dengan tiga penanda sudut (kiri-atas, kanan-atas, kiri-bawah) tidak ada pada QR, jadi dilewati.
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8)) continue
      markRect(cr - 2, cc - 2, 5, 5)
    }
  }
  // Version info (version >= 7)
  if (version >= 7) {
    markRect(0, size - 11, 6, 3)
    markRect(size - 11, 0, 3, 6)
  }
  return fn
}

// 45 karakter mode alfanumerik QR, berurutan sesuai standar. Dua karakter dikodekan sebagai satu angka 11 bit = 45 x indeks pertama + indeks kedua.
const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'

/**
 * Membaca aliran bit data QR menjadi teks.
 * Parameter: bytes (byte data setelah koreksi), version (menentukan lebar kolom panjang). Nilai kembali: teks UTF-8, atau null bila kosong atau rusak.
 * Setiap segmen diawali 4 bit mode: 1 = angka, 2 = alfanumerik, 4 = byte, 7 = ECI (penetapan penyandian; hanya dibaca dan diabaikan), 0 = penutup. Mode lain (misalnya Kanji) -> null.
 * Lebar kolom jumlah karakter bergantung versi: byte 8 bit (versi 1-9) atau 16 bit, alfanumerik 9 atau 11 bit, angka 10 atau 12 bit.
 * Catatan: semua byte hasil dibaca sebagai UTF-8. Untuk URL (ASCII) ini aman; standar QR memakai ISO-8859-1 secara bawaan, jadi huruf bukan-ASCII bisa salah baca (dugaan, tidak diuji di sini).
 */
function decodeDataBitstream(bytes: Uint8Array, version: number): string | null {
  let bitPos = 0
  const totalBits = bytes.length * 8
  // readBits(count) membaca count bit mulai dari bitPos (bit paling berarti dulu) dan memajukan bitPos; mengembalikan null bila data habis.
  const readBits = (count: number): number | null => {
    if (bitPos + count > totalBits) return null
    let v = 0
    for (let i = 0; i < count; i++) {
      const byteIdx = bitPos >> 3
      const bitIdx = 7 - (bitPos & 7)
      v = (v << 1) | ((bytes[byteIdx] >> bitIdx) & 1)
      bitPos++
    }
    return v
  }

  const outBytes: number[] = []
  while (bitPos + 4 <= totalBits) {
    const mode = readBits(4)
    if (mode === null || mode === 0) break
    if (mode === 4) {
      // Mode byte: tiap karakter 8 bit, langsung dimasukkan sebagai byte.
      // Byte mode
      const lenBits = version <= 9 ? 8 : 16
      const count = readBits(lenBits)
      if (count === null) return null
      for (let i = 0; i < count; i++) {
        const b = readBits(8)
        if (b === null) return null
        outBytes.push(b)
      }
    } else if (mode === 2) {
      // Mode alfanumerik: dua karakter per 11 bit (pair / 45 dan pair % 45 adalah dua indeks), sisa satu karakter memakai 6 bit.
      // Alphanumeric mode
      const lenBits = version <= 9 ? 9 : 11
      const count = readBits(lenBits)
      if (count === null) return null
      let rem = count
      while (rem >= 2) {
        const pair = readBits(11)
        if (pair === null) return null
        const c1 = ALPHANUMERIC_CHARS[Math.floor(pair / 45)]
        const c2 = ALPHANUMERIC_CHARS[pair % 45]
        if (!c1 || !c2) return null
        outBytes.push(c1.charCodeAt(0), c2.charCodeAt(0))
        rem -= 2
      }
      if (rem === 1) {
        const single = readBits(6)
        if (single === null || !ALPHANUMERIC_CHARS[single]) return null
        outBytes.push(ALPHANUMERIC_CHARS[single].charCodeAt(0))
      }
    } else if (mode === 1) {
      // Mode angka: tiga digit per 10 bit (nilai harus di bawah 1000), sisa dua digit per 7 bit (di bawah 100), sisa satu digit per 4 bit (di bawah 10). padStart menambah angka 0 di depan.
      // Numeric mode
      const lenBits = version <= 9 ? 10 : 12
      const count = readBits(lenBits)
      if (count === null) return null
      let rem = count
      while (rem >= 3) {
        const v = readBits(10)
        if (v === null || v >= 1000) return null
        for (const ch of String(v).padStart(3, '0')) outBytes.push(ch.charCodeAt(0))
        rem -= 3
      }
      if (rem === 2) {
        const v = readBits(7)
        if (v === null || v >= 100) return null
        for (const ch of String(v).padStart(2, '0')) outBytes.push(ch.charCodeAt(0))
      } else if (rem === 1) {
        const v = readBits(4)
        if (v === null || v >= 10) return null
        outBytes.push(String(v).charCodeAt(0))
      }
    } else if (mode === 7) {
      // ECI hanya dibaca 8 bit lalu diabaikan; dekoder tidak berpindah penyandian.
      // ECI assignment: skip 1 byte assignment number (UTF-8 = 26)
      const eci = readBits(8)
      if (eci === null) return null
    } else {
      return null
    }
  }

  if (outBytes.length === 0) return null
  return Buffer.from(outBytes).toString('utf8').trim() || null
}

/** Dekode matriks modul biner `size x size` (1=gelap, 0=terang) yang sudah berorientasi normal. */
export function decodeQrMatrix(matrix: Uint8Array, size: number): string | null {
  // Ukuran QR = 17 + 4 x versi modul per sisi. Hanya versi bulat 1 sampai 10 yang didukung.
  const version = (size - 17) / 4
  if (!Number.isInteger(version) || version < 1 || version > 10) return null
  const ecTable = QR_EC_TABLE[version]
  if (!ecTable) return null

  // bitAt(r, c) = nilai modul di baris r kolom c (1 = gelap), diambil bit terendahnya.
  const bitAt = (r: number, c: number) => matrix[r * size + c] & 1

  // Informasi format tersimpan dua kali di QR: salinan 1 melingkari penanda sudut kiri-atas, salinan 2 terbelah di kiri-bawah dan kanan-atas. Daftar koordinat di bawah menunjuk 15 modul tiap salinan,
  // dibaca dengan bit paling berarti lebih dulu.
  // Read copy 1 of format info (MSB first: bits 14..0)
  const f1Coords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  const f2Coords: Array<[number, number]> = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
  ]
  let raw1 = 0
  let raw2 = 0
  for (let i = 0; i < 15; i++) {
    raw1 = (raw1 << 1) | bitAt(f1Coords[i][0], f1Coords[i][1])
    raw2 = (raw2 << 1) | bitAt(f2Coords[i][0], f2Coords[i][1])
  }
  // Dari dua salinan didapat tingkat koreksi dan nomor mask; kegagalan membaca format berarti QR tidak bisa didekode.
  const fmt = decodeFormatInfo(raw1, raw2)
  if (!fmt) return null
  const spec = ecTable[fmt.ecBits]
  if (!spec) return null

  // Pembacaan modul data: kolom dibaca berpasangan dari kanan ke kiri, zig-zag naik lalu turun bergantian, sambil melewati modul fungsi dan kolom garis penentu waktu (kolom 6).
  // Tiap bit di-unmask (XOR bila mask berlaku di posisi itu), lalu delapan bit disusun menjadi satu byte (codeword).
  const fnMask = buildFunctionMask(version, size)
  const rawCodewords: number[] = []
  let currentByte = 0
  let bitsInByte = 0
  let upward = true

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col-- // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx
        if (fnMask[r * size + c]) continue
        let bit = bitAt(r, c)
        if (applyMaskBit(fmt.mask, r, c)) bit ^= 1
        currentByte = (currentByte << 1) | bit
        bitsInByte++
        if (bitsInByte === 8) {
          rawCodewords.push(currentByte)
          currentByte = 0
          bitsInByte = 0
        }
      }
    }
    upward = !upward
  }

  // QR menyisipkan byte dari beberapa blok secara bergantian (interleave): pertama byte data ke-0 tiap blok, ke-1 tiap blok, dst., lalu byte pemulih dengan pola sama. Bagian ini mengembalikannya ke tiap blok.
  // De-interleave blocks
  const blockSpecs: number[] = []
  for (const [count, dataLen] of spec.blocks) {
    for (let i = 0; i < count; i++) blockSpecs.push(dataLen)
  }
  const numBlocks = blockSpecs.length
  const totalData = blockSpecs.reduce((a, b) => a + b, 0)
  const totalExpected = totalData + numBlocks * spec.ecPerBlock
  if (rawCodewords.length < totalExpected) return null

  const blocks = blockSpecs.map((dLen) => new Uint8Array(dLen + spec.ecPerBlock))
  const maxDataLen = Math.max(...blockSpecs)
  let ptr = 0
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < blockSpecs[b]) blocks[b][col] = rawCodewords[ptr++]
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (let b = 0; b < numBlocks; b++) {
      blocks[b][blockSpecs[b] + col] = rawCodewords[ptr++]
    }
  }

  // Tiap blok diperbaiki dengan Reed-Solomon, lalu semua byte data digabung berurutan dan dibaca sebagai aliran bit. Satu blok yang gagal diperbaiki membatalkan seluruh QR.
  const correctedData = new Uint8Array(totalData)
  let outOff = 0
  for (let b = 0; b < numBlocks; b++) {
    const corrected = rsCorrectBlock(blocks[b], spec.ecPerBlock)
    if (!corrected) return null
    correctedData.set(corrected, outOff)
    outOff += corrected.length
  }

  return decodeDataBitstream(correctedData, version)
}

// ============================================================================
// 4. Finder Pattern Localization & Grid Sampling on Grayscale / RGBA Images
// ============================================================================

// Satu kandidat pusat penanda sudut (finder pattern, kotak 7x7 modul di tiga sudut QR): posisi x dan y, perkiraan ukuran satu modul (moduleSize), dan berapa kali kandidat ini ditemukan (count).
interface FinderCenter {
  x: number
  y: number
  moduleSize: number
  count: number
}

/**
 * Memeriksa apakah lima panjang deret berselang-seling (gelap, terang, gelap, terang, gelap) berperbandingan 1:1:3:1:1, ciri penanda sudut QR.
 * Parameter: counts (lima panjang). Nilai kembali: perkiraan ukuran satu modul (total / 7), atau 0 bila tidak cocok. Toleransi 55 persen dari satu modul (dan tiga kali lipatnya untuk bagian tengah).
 */
function matchesFinderRatio(counts: number[]): number {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (total < 7) return 0
  const unit = total / 7
  const maxVar = unit * 0.55
  if (
    Math.abs(counts[0] - unit) < maxVar &&
    Math.abs(counts[1] - unit) < maxVar &&
    Math.abs(counts[2] - 3 * unit) < 3 * maxVar &&
    Math.abs(counts[3] - unit) < maxVar &&
    Math.abs(counts[4] - unit) < maxVar
  ) {
    return unit
  }
  return 0
}

/**
 * Memastikan kandidat penanda sudut dari pemindaian horizontal juga berperbandingan 1:1:3:1:1 secara vertikal di kolom yang sama (pencegah salah deteksi).
 * Parameter: bin (gambar biner), w dan h (ukuran), cx dan cy (titik tengah kandidat), expectedUnit (ukuran modul dari pemindaian horizontal).
 * Nilai kembali: { y pusat vertikal, unit } atau null. Panjang tiap deret dibatasi (maxRun) supaya garis vertikal panjang pada gambar buatan tidak membuat fungsi menelusuri seluruh tinggi gambar.
 */
function verifyVerticalFinder(
  bin: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  expectedUnit: number,
): { y: number; unit: number } | null {
  const ix = Math.round(cx)
  const iy = Math.round(cy)
  if (ix < 0 || ix >= w || iy < 0 || iy >= h || bin[iy * w + ix] !== 1) return null

  // Satu run di kolom ini tidak mungkin lebih panjang dari beberapa modul. Dibatasi supaya gambar buatan
  // (garis vertikal panjang) tidak membuat tiap kandidat menelusuri seluruh tinggi gambar.
  const maxRun = Math.ceil(expectedUnit * 5) + 2
  let y = iy
  let overflow = false
  const run = (step: 1 | -1, color: 0 | 1): number => {
    let n = 0
    while (y >= 0 && y < h && bin[y * w + ix] === color && n <= maxRun) {
      n++
      y += step
    }
    if (n > maxRun) overflow = true
    return n
  }

  const counts = [0, 0, 0, 0, 0]
  // `run` menelusuri piksel searah step selama warnanya sama, mengisi counts; y adalah penunjuk bersama yang berpindah. Dari titik tengah dihitung deret gelap tengah, terang, dan gelap ke atas, lalu ke bawah.
  // Walk up from center black
  counts[2] += run(-1, 1)
  counts[1] += run(-1, 0)
  counts[0] += run(-1, 1)
  // Walk down from center black
  y = iy + 1
  counts[2] += run(1, 1)
  counts[3] += run(1, 0)
  counts[4] += run(1, 1)
  if (overflow) return null

  const unit = matchesFinderRatio(counts)
  if (unit <= 0) return null
  if (Math.abs(unit - expectedUnit) > Math.max(1.5, expectedUnit * 0.45)) return null
  // Titik tengah vertikal = posisi akhir penelusuran ke bawah dikurangi dua deret terakhir dan setengah deret tengah.
  const centerY = y - counts[4] - counts[3] - counts[2] / 2
  return { y: centerY, unit }
}

/**
 * Mengubah satu wilayah gambar RGBA menjadi biner (1 = gelap, 0 = terang).
 * Parameter: rgba, imgW (lebar gambar penuh), rx, ry, rw, rh (kotak wilayah). Nilai kembali: larik rw x rh berisi 0 atau 1.
 * Piksel transparan digabung dengan latar putih; kecerahan dihitung dengan bobot 0,299 merah + 0,587 hijau + 0,114 biru (rumus luminans standar); ambang = titik tengah antara kecerahan terendah dan tertinggi di wilayah itu.
 * Kelemahan: satu ambang untuk seluruh wilayah, jadi foto dengan pencahayaan tidak merata bisa gagal (keterbatasan desain, bukan galat).
 */
function binarizeRegion(rgba: Uint8Array, imgW: number, rx: number, ry: number, rw: number, rh: number): Uint8Array {
  const gray = new Uint8Array(rw * rh)
  let minL = 255
  let maxL = 0
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const p = ((ry + y) * imgW + (rx + x)) * 4
      const a = rgba[p + 3] / 255
      // Composite transparent pixels over white background
      const r = rgba[p] * a + 255 * (1 - a)
      const g = rgba[p + 1] * a + 255 * (1 - a)
      const b = rgba[p + 2] * a + 255 * (1 - a)
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
      gray[y * rw + x] = lum
      if (lum < minL) minL = lum
      if (lum > maxL) maxL = lum
    }
  }
  const thresh = Math.round((minL + maxL) / 2)
  const bin = new Uint8Array(rw * rh)
  for (let i = 0; i < gray.length; i++) {
    bin[i] = gray[i] < thresh ? 1 : 0
  }
  return bin
}

/** Batas kandidat pusat finder yang disimpan. Pola kotak-kotak buatan bisa menghasilkan ratusan ribu kecocokan. */
const MAX_FINDER_CANDIDATES = 64
/** Anggaran waktu pemindaian QR per gambar (ms). Poster asli selesai dalam puluhan milidetik. */
export const QR_SCAN_BUDGET_MS = 1000

/** Tambah kandidat; bila penuh, buang kandidat dengan hitungan terendah (finder asli terkumpul di banyak baris). */
function addFinderCandidate(centers: FinderCenter[], cand: FinderCenter): void {
  if (centers.length < MAX_FINDER_CANDIDATES) {
    centers.push(cand)
    return
  }
  let lowest = 0
  for (let i = 1; i < centers.length; i++) if (centers[i].count < centers[lowest].count) lowest = i
  if (centers[lowest].count <= cand.count) centers[lowest] = cand
}

/**
 * Mencari kandidat pusat penanda sudut di gambar biner dengan memindai baris demi baris.
 * Parameter: bin, w, h, deadline (batas waktu dalam milidetik epoch). Nilai kembali: paling banyak 12 kandidat dengan hitungan penemuan tertinggi.
 * Cara kerja: mesin keadaan menghitung deret gelap-terang-gelap-terang-gelap sepanjang baris; saat lima deret lengkap berperbandingan 1:1:3:1:1 dan dikonfirmasi secara vertikal, posisinya dicatat.
 * Kandidat yang berdekatan digabung dengan rata-rata berjalan (count naik). Pemindaian berhenti bila melewati deadline.
 */
function findFinderCenters(bin: Uint8Array, w: number, h: number, deadline: number): FinderCenter[] {
  const centers: FinderCenter[] = []
  // Untuk gambar tinggi (lebih dari 500 piksel) hanya setiap baris kedua yang dipindai; penanda sudut cukup besar sehingga tetap tertangkap.
  const rowStep = h > 500 ? 2 : 1

  for (let y = 0; y < h; y += rowStep) {
    // Cadangan terakhir: gambar buatan tidak boleh menahan proses lebih lama dari anggaran waktu.
    if (Date.now() > deadline) break
    const counts = [0, 0, 0, 0, 0]
    // state 0..4 menunjuk deret ke berapa yang sedang dihitung: 0 gelap, 1 terang, 2 gelap, 3 terang, 4 gelap. Piksel gelap setelah deret terang memajukan state; piksel terang setelah deret gelap memajukan state.
    let state = 0
    for (let x = 0; x < w; x++) {
      const dark = bin[y * w + x] === 1
      if (dark) {
        if (state % 2 === 1) state++
        counts[state]++
      } else {
        if (state % 2 === 0) {
          if (state === 4) {
            const unit = matchesFinderRatio(counts)
            if (unit > 0) {
              const cx = x - counts[4] - counts[3] - counts[2] / 2
              const v = verifyVerticalFinder(bin, w, h, cx, y, unit)
              if (v) {
                const mod = (unit + v.unit) / 2
                let merged = false
                // Gabung dengan kandidat yang sudah ada bila jaraknya kurang dari max(8 piksel, 3,5 x ukuran modul): rata-rata berjalan posisi dan ukuran modul, count bertambah.
                for (const fc of centers) {
                  if (Math.hypot(fc.x - cx, fc.y - v.y) <= Math.max(8, mod * 3.5)) {
                    const n = fc.count + 1
                    fc.x = (fc.x * fc.count + cx) / n
                    fc.y = (fc.y * fc.count + v.y) / n
                    fc.moduleSize = (fc.moduleSize * fc.count + mod) / n
                    fc.count = n
                    merged = true
                    break
                  }
                }
                if (!merged) addFinderCandidate(centers, { x: cx, y: v.y, moduleSize: mod, count: 1 })
              }
            }
            // Jendela geser: setelah satu pola diuji (cocok atau tidak), deret ke-3 sampai ke-5 menjadi deret ke-1 sampai ke-3 dan penghitungan dilanjutkan dari deret terang berikutnya.
            counts[0] = counts[2]
            counts[1] = counts[3]
            counts[2] = counts[4]
            counts[3] = 1
            counts[4] = 0
            state = 3
          } else {
            state++
            counts[state]++
          }
        } else {
          counts[state]++
        }
      }
    }
    // Pola yang berakhir tepat di tepi kanan baris tidak terpicu oleh piksel terang berikutnya, jadi diperiksa di sini.
    if (state === 4) {
      const unit = matchesFinderRatio(counts)
      if (unit > 0) {
        const cx = w - counts[4] - counts[3] - counts[2] / 2
        const v = verifyVerticalFinder(bin, w, h, cx, y, unit)
        if (v) {
          const mod = (unit + v.unit) / 2
          addFinderCandidate(centers, { x: cx, y: v.y, moduleSize: mod, count: 1 })
        }
      }
    }
  }

  return centers.sort((a, b) => b.count - a.count).slice(0, 12)
}

/**
 * Mencoba mendekode QR dari tiga penanda sudut.
 * Parameter: bin, w, h, trio (tiga kandidat). Nilai kembali: teks QR, atau null.
 * Langkah: (1) tentukan penanda kiri-atas (titik di seberang sisi terpanjang segitiga); (2) hasil kali silang menentukan mana kanan-atas dan mana kiri-bawah; (3) tolak bila kedua kaki lebih pendek dari 14 piksel atau
 * rasionya di luar 0,75 sampai 1,33 (bukan hampir persegi); (4) perkirakan versi dari jarak antar penanda sudut dan ukuran modul, coba versi terdekat serta plus minus 1; (5) ambil sampel modul pada grid hasil pemetaan
 * (kombinasi geser dan putar, tanpa koreksi perspektif); (6) dekode matriks hasilnya.
 */
function tryDecodeFromThreeFinders(bin: Uint8Array, w: number, h: number, trio: [FinderCenter, FinderCenter, FinderCenter]): string | null {
  // Segitiga tiga penanda sudut: sisi terpanjang (sisi miring) menghubungkan dua sudut kanan-atas dan kiri-bawah, jadi titik di seberangnya adalah kiri-atas. Dengan cara ini QR yang diputar tetap terbaca.
  // Determine which point is TL (vertex opposite longest hypotenuse)
  const d01 = Math.hypot(trio[0].x - trio[1].x, trio[0].y - trio[1].y)
  const d12 = Math.hypot(trio[1].x - trio[2].x, trio[1].y - trio[2].y)
  const d02 = Math.hypot(trio[0].x - trio[2].x, trio[0].y - trio[2].y)

  let tl: FinderCenter
  let pA: FinderCenter
  let pB: FinderCenter
  if (d12 >= d01 && d12 >= d02) {
    tl = trio[0]; pA = trio[1]; pB = trio[2]
  } else if (d02 >= d01 && d02 >= d12) {
    tl = trio[1]; pA = trio[0]; pB = trio[2]
  } else {
    tl = trio[2]; pA = trio[0]; pB = trio[1]
  }

  // Cross product determines TR vs BL: in screen coords (x right, y down), (TR - TL) x (BL - TL) > 0
  const cross = (pA.x - tl.x) * (pB.y - tl.y) - (pA.y - tl.y) * (pB.x - tl.x)
  const tr = cross > 0 ? pA : pB
  const bl = cross > 0 ? pB : pA

  const legX = Math.hypot(tr.x - tl.x, tr.y - tl.y)
  const legY = Math.hypot(bl.x - tl.x, bl.y - tl.y)
  // Panjang kaki = jarak kiri-atas ke kanan-atas dan ke kiri-bawah. Dalam QR kedua kaki sama panjang (size - 7 modul), sehingga rasio jauh dari 1 berarti bukan QR.
  if (legX < 14 || legY < 14) return null
  const ratio = legX / legY
  if (ratio < 0.75 || ratio > 1.33) return null

  // Jarak antar pusat penanda sudut = (jumlah modul per sisi - 7) modul, jadi sisi QR ~ jarak dibagi ukuran modul + 7. Versi = (sisi - 17) / 4, dibulatkan dan dijepit ke 1 sampai 10.
  const avgMod = (tl.moduleSize + tr.moduleSize + bl.moduleSize) / 3
  const estDim = Math.round((legX + legY) / (2 * avgMod)) + 7
  const baseVersion = Math.max(1, Math.min(10, Math.round((estDim - 17) / 4)))

  // Try nearest version and +/- 1 in case of slight module-size rounding drift
  const versions = [baseVersion, baseVersion - 1, baseVersion + 1].filter((v, i, a) => v >= 1 && v <= 10 && a.indexOf(v) === i)

  for (const v of versions) {
    const size = 17 + 4 * v
    // Vektor satu modul: (kanan-atas - kiri-atas) dibagi (size - 7) untuk arah kolom, (kiri-bawah - kiri-atas) dibagi (size - 7) untuk arah baris.
    const span = size - 7
    const ux = (tr.x - tl.x) / span
    const uy = (tr.y - tl.y) / span
    const vx = (bl.x - tl.x) / span
    const vy = (bl.y - tl.y) / span

    const matrix = new Uint8Array(size * size)
    let outOfBounds = false
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        // Pusat modul (r, c) = kiri-atas + (c - 3) x vektor kolom + (r - 3) x vektor baris; pusat penanda sudut kiri-atas berada di modul (3, 3). Diambil piksel terdekat (dibulatkan).
        const sx = Math.round(tl.x + (c - 3) * ux + (r - 3) * vx)
        const sy = Math.round(tl.y + (c - 3) * uy + (r - 3) * vy)
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) {
          outOfBounds = true
          break
        }
        matrix[r * size + c] = bin[sy * w + sx]
      }
      if (outOfBounds) break
    }
    if (outOfBounds) continue

    const decoded = decodeQrMatrix(matrix, size)
    if (decoded) return decoded
  }
  return null
}

/** Memindai seluruh gambar RGBA dan sub-wilayah (4 kuadran + tengah) untuk mendeteksi 0..N kode QR. */
export function decodeQrStringsFromRgba(image: RgbaImage): string[] {
  const { width, height, data } = image
  if (width < 21 || height < 21 || data.length < width * height * 4) return []

  // Wilayah yang dipindai: gambar utuh; bila lebar dan tinggi minimal 200, ditambah empat kuadran supaya QR kecil di sudut poster lebih mudah ketemu (ambang biner dihitung per wilayah).
  const regions: Array<[number, number, number, number]> = [[0, 0, width, height]]
  if (width >= 200 && height >= 200) {
    const hw = Math.floor(width / 2)
    const hh = Math.floor(height / 2)
    // 4 kuadran dengan sedikit overlap agar QR di dekat garis tengah tetap utuh
    // Catatan: hw (setengah lebar) selalu lebih kecil dari 60 persen lebar, sehingga Math.min selalu memilih hw dan kuadran sebenarnya tidak tumpang tindih. Komentar di atas menyebut "sedikit overlap",
    // jadi kemungkinan maksud penulis memakai Math.max (dugaan; perilaku sekarang tetap berjalan karena wilayah gambar utuh juga dipindai).
    const ow = Math.min(hw, Math.floor(width * 0.6))
    const oh = Math.min(hh, Math.floor(height * 0.6))
    regions.push(
      [0, 0, ow, oh],
      [width - ow, 0, ow, oh],
      [0, height - oh, ow, oh],
      [width - ow, height - oh, ow, oh],
    )
  }

  // Set menampung teks QR unik. deadline = batas waktu total pemindaian (QR_SCAN_BUDGET_MS) sehingga gambar buatan tidak menahan proses.
  const found = new Set<string>()
  const deadline = Date.now() + QR_SCAN_BUDGET_MS
  for (const [rx, ry, rw, rh] of regions) {
    if (Date.now() > deadline) break
    const bin = binarizeRegion(data, width, rx, ry, rw, rh)
    const centers = findFinderCenters(bin, rw, rh, deadline)
    if (centers.length < 3) continue
    // Coba semua kombinasi tiga dari maksimal 8 kandidat teratas (paling banyak 56 kombinasi); tiap kombinasi dicoba didekode.
    for (let i = 0; i < centers.length && i < 8; i++) {
      for (let j = i + 1; j < centers.length && j < 8; j++) {
        for (let k = j + 1; k < centers.length && k < 8; k++) {
          const text = tryDecodeFromThreeFinders(bin, rw, rh, [centers[i], centers[j], centers[k]])
          if (text) found.add(text)
        }
      }
    }
    // Bila gambar utuh sudah menghasilkan QR dan gambar kecil (kurang dari 400 piksel di kedua sisi), kuadran tidak perlu dipindai lagi.
    if (found.size > 0 && rx === 0 && ry === 0 && rw === width && rh === height) {
      // Sudah dapat hasil dari gambar utuh; lanjutkan kuadran hanya bila gambar besar berpotensi punya QR lain.
      if (width < 400 && height < 400) break
    }
  }
  return [...found]
}

// ============================================================================
// 5. Optional Chromium Canvas Fallback for JPEG / WebP (concurrency capped to 1)
// ============================================================================

// Pembatas konkurensi Chromium: activeQrBrowser = jumlah dekode yang sedang jalan (maksimal 1), qrBrowserQueue = daftar pemanggil yang menunggu (maksimal MAX_QR_BROWSER_WAITING).
let activeQrBrowser = 0
const qrBrowserQueue: Array<() => void> = []
/** Antrean tunggu Chromium dibatasi: permintaan ke-(N+1) langsung dilewati (hasil QR kosong) alih-alih menumpuk gambar 5 MB di memori. */
export const MAX_QR_BROWSER_WAITING = 2
/** Batas waktu total satu dekode lewat Chromium (peluncuran + render + pembacaan piksel). */
export const QR_BROWSER_TIMEOUT_MS = 20_000
/** Batas dimensi gambar JPEG/WebP yang boleh dibuka Chromium (hindari gambar raksasa yang memboroskan memori). */
export const MAX_QR_BROWSER_SIDE = 12_000
export const MAX_QR_BROWSER_PIXELS = 50_000_000

/**
 * Menjalankan fungsi fn hanya bila ada slot Chromium; selebihnya antre atau dilewati.
 * Parameter: fn (pekerjaan), fallback (nilai bila antrean penuh). Nilai kembali: hasil fn, atau fallback.
 * Cara kerja: bila sudah ada satu yang berjalan, pemanggil baru menunggu di antrean; bila antrean sudah berisi MAX_QR_BROWSER_WAITING, langsung mengembalikan fallback (hasil QR kosong) agar gambar besar tidak menumpuk di memori.
 * Blok finally mengurangi penghitung lalu membangunkan pemanggil berikutnya. Karena JavaScript berjalan satu utas, penghitung ini aman tanpa kunci khusus.
 */
async function withQrBrowserSlot<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  if (activeQrBrowser >= 1) {
    if (qrBrowserQueue.length >= MAX_QR_BROWSER_WAITING) return fallback
    await new Promise<void>((resolve) => qrBrowserQueue.push(resolve))
  }
  activeQrBrowser++
  try {
    return await fn()
  } finally {
    activeQrBrowser--
    const next = qrBrowserQueue.shift()
    if (next) next()
  }
}

/**
 * Baca lebar x tinggi dari header JPEG atau WebP tanpa mendekode piksel. null bila header tidak bisa dibaca
 * (gambar seperti itu tidak dibuka di Chromium).
 */
export function peekImageDimensions(buf: Buffer, mimeType: PosterImageMime): { width: number; height: number } | null {
  try {
    if (mimeType === 'image/jpeg') {
      // Penelusuran segmen JPEG mulai setelah penanda SOI (2 byte). Setiap segmen diawali 0xFF dan kode penanda. Penanda tanpa panjang (SOI, TEM, RST0-RST7) dilompati; byte 0xFF pengisi dilewati.
      // Segmen SOF (kode 0xC0-0xCF kecuali 0xC4 = tabel Huffman, 0xC8 = cadangan, 0xCC = tabel aritmetika) memuat tinggi lalu lebar (masing-masing 2 byte big-endian) pada offset 5 dan 7 dari penanda.
      let off = 2
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) {
          off++
          continue
        }
        const marker = buf[off + 1]
        if (marker === 0xff) {
          off++
          continue
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2
          continue
        }
        const len = buf.readUInt16BE(off + 2)
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
        if (isSof) return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
        if (len < 2) return null
        off += 2 + len
      }
      return null
    }
    if (mimeType === 'image/webp') {
      // WebP berupa wadah RIFF; 4 byte pada offset 12 menyebut jenis: "VP8X" (diperluas; lebar-1 dan tinggi-1 masing-masing 3 byte little-endian), "VP8L" (lossless; lebar-1 dan tinggi-1 masing-masing 14 bit setelah byte tanda 0x2F),
      // "VP8 " (lossy; setelah kode awal bingkai 9D 01 2A, lebar dan tinggi masing-masing 14 bit). Jenis lain -> null.
      const kind = buf.subarray(12, 16).toString('ascii')
      if (kind === 'VP8X' && buf.length >= 30) return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (kind === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21)
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
      }
      if (kind === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      return null
    }
  } catch {
    return null
  }
  return null
}

/**
 * Apakah gambar JPEG/WebP cukup kecil untuk dibuka di Chromium: dimensinya terbaca, tiap sisi paling banyak MAX_QR_BROWSER_SIDE, dan total piksel paling banyak MAX_QR_BROWSER_PIXELS.
 * Header yang tidak terbaca (null) berarti ditolak, supaya gambar raksasa atau rusak tidak membuat Chromium memakan memori.
 */
export function isBrowserDecodableSize(buf: Buffer, mimeType: PosterImageMime): boolean {
  const dim = peekImageDimensions(buf, mimeType)
  if (!dim || dim.width < 1 || dim.height < 1) return false
  return dim.width <= MAX_QR_BROWSER_SIDE && dim.height <= MAX_QR_BROWSER_SIDE && dim.width * dim.height <= MAX_QR_BROWSER_PIXELS
}

/**
 * Membaca QR dari JPEG atau WebP lewat kanvas Chromium.
 * Parameter: buffer (isi gambar), mimeType. Nilai kembali: daftar teks QR (kosong bila gagal; fungsi ini tidak melempar).
 * Langkah: (1) lewati bila env QR_BROWSER_DECODER bernilai "false" atau ukuran gambar terlalu besar; (2) masuk slot Chromium; (3) muat playwright secara dinamis (hanya saat dibutuhkan), buka Chromium tanpa tampilan;
 * (4) di dalam halaman, muat gambar dari data URL, perkecil sisi terpanjang ke maksimal 1400 piksel, gambar ke kanvas, coba BarcodeDetector bawaan peramban bila ada, lalu ambil piksel RGBA;
 * (5) dengan batas waktu QR_BROWSER_TIMEOUT_MS; (6) gabungkan hasil BarcodeDetector dengan hasil dekoder murni atas piksel itu; (7) selalu tutup Chromium di finally.
 * Efek samping: meluncurkan proses Chromium (berat), maksimal satu sekaligus. Kalau diubah: menghapus penutupan browser di finally membocorkan proses Chromium.
 */
async function decodeNonPngViaChromium(buffer: Buffer, mimeType: PosterImageMime): Promise<string[]> {
  if (process.env.QR_BROWSER_DECODER === 'false') return []
  if (!isBrowserDecodableSize(buffer, mimeType)) return []
  return withQrBrowserSlot(async () => {
    let browser: any = null
    try {
      // import() dinamis = modul playwright baru dimuat saat jalur ini benar-benar dipakai, sehingga backend tidak menanggung biaya muat bila semua gambar PNG.
      const { chromium } = await import('playwright')
      browser = await chromium.launch(chromiumLaunchOptions({ headless: true, timeout: QR_BROWSER_TIMEOUT_MS }))
      const context = await browser.newContext()
      const page = await context.newPage()
      const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`
      // Fungsi di dalam page.evaluate berjalan DI DALAM Chromium (bukan di Node), jadi hanya bisa memakai API peramban (Image, canvas, BarcodeDetector); hasilnya dikirim kembali sebagai data biasa (rgba diubah ke Array biasa).
      const evaluation = page.evaluate(async (src: string) => {
        const img = new Image()
        img.src = src
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error('img load failed'))
        })
        const scale = Math.min(1, 1400 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
        const w = Math.max(1, Math.round(img.naturalWidth * scale))
        const h = Math.max(1, Math.round(img.naturalHeight * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) return { barcodeTexts: [] as string[], width: 0, height: 0, rgba: [] as number[] }
        ctx.drawImage(img, 0, 0, w, h)
        const barcodeTexts: string[] = []
        try {
          // BarcodeDetector adalah API pendeteksi barcode bawaan sebagian peramban; tidak selalu tersedia (cek keberadaannya dulu). Galatnya diabaikan karena dekoder murni masih menjadi cadangan.
          const Detector = (globalThis as any).BarcodeDetector
          if (Detector) {
            const det = new Detector({ formats: ['qr_code'] })
            const codes = await det.detect(canvas)
            for (const c of codes ?? []) {
              if (typeof c?.rawValue === 'string' && c.rawValue.trim()) barcodeTexts.push(c.rawValue.trim())
            }
          }
        } catch {}
        const imgData = ctx.getImageData(0, 0, w, h)
        return { barcodeTexts, width: w, height: h, rgba: Array.from(imgData.data) }
      }, dataUrl)
      // Pola batas waktu: Promise.race antara evaluasi dan promise yang menolak setelah QR_BROWSER_TIMEOUT_MS. Timer selalu dibersihkan di finally agar tidak menahan proses Node tetap hidup.
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('qr browser timeout')), QR_BROWSER_TIMEOUT_MS)
      })
      let extracted: Awaited<typeof evaluation>
      try {
        extracted = await Promise.race([evaluation, timeout])
      } finally {
        if (timer) clearTimeout(timer)
        // Bila batas waktu menang, browser ditutup di finally luar dan evaluasi yang tertinggal ditolak; jangan jadi unhandled.
        evaluation.catch(() => {})
      }

      // Gabungkan teks dari BarcodeDetector dengan hasil dekoder murni terhadap piksel yang sama (Set membuang duplikat).
      const results = new Set<string>(extracted.barcodeTexts)
      if (extracted.width >= 21 && extracted.height >= 21 && extracted.rgba.length >= extracted.width * extracted.height * 4) {
        const fromPure = decodeQrStringsFromRgba({
          width: extracted.width,
          height: extracted.height,
          data: Uint8Array.from(extracted.rgba),
        })
        for (const s of fromPure) results.add(s)
      }
      return [...results]
    } catch {
      return []
    } finally {
      if (browser) {
        try {
          await browser.close()
        } catch {}
      }
    }
  }, [])
}

// Hasil akhir: rawTexts (isi mentah semua QR), urls (URL publik yang lolos penyaringan), rejectedUrls (URL atau skema yang ditolak), method (cara baca: 'png_native' = dekoder PNG di Node, 'chromium_canvas' = lewat Chromium, 'none' = tidak ada hasil).
export interface QrDecodeResult {
  rawTexts: string[]
  urls: string[]
  rejectedUrls: string[]
  method: 'png_native' | 'chromium_canvas' | 'none'
}

// Opsi: enableBrowserFallback (false = jangan pakai Chromium) dan customNonPngDecoder (pengganti dekoder JPEG/WebP; dipakai tes agar tidak meluncurkan Chromium sungguhan).
export interface QrDecodeOptions {
  enableBrowserFallback?: boolean
  customNonPngDecoder?: (buffer: Buffer, mimeType: PosterImageMime) => Promise<string[]>
}

/**
 * Menyaring teks hasil pembacaan QR menjadi URL aman.
 * Parameter: rawTexts (isi mentah QR). Nilai kembali: { urls (URL http/https publik), rejectedUrls (ditolak) }, keduanya tanpa duplikat.
 * Langkah: untuk tiap teks, ambil URL di dalamnya; bila tidak ada URL tetapi teks diawali skema (regex /^[a-z][a-z0-9+.-]*:/i, mis. "javascript:..."), seluruh teks dicatat sebagai ditolak;
 * tiap URL yang ditemukan lolos hanya bila isPublicHttpUrl bernilai true (alamat internal seperti localhost atau jaringan privat ditolak). Set `seen` mencegah URL sama dicatat dua kali.
 */
export function extractQrUrlsFromStrings(rawTexts: readonly string[]): { urls: string[]; rejectedUrls: string[] } {
  const urls: string[] = []
  const rejectedUrls: string[] = []
  const seen = new Set<string>()

  for (const raw of rawTexts) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const candidates = extractUrlsFromText(trimmed)
    // Tangani juga skema non-http (seperti javascript:) yang sengaja dimasukkan ke QR agar tercatat sebagai rejected.
    if (candidates.length === 0 && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      if (!seen.has(trimmed)) {
        seen.add(trimmed)
        rejectedUrls.push(trimmed)
      }
      continue
    }
    for (const url of candidates) {
      if (seen.has(url)) continue
      seen.add(url)
      if (isPublicHttpUrl(url)) urls.push(url)
      else rejectedUrls.push(url)
    }
  }
  return { urls, rejectedUrls }
}

/**
 * Dekode seluruh kode QR di dalam gambar poster (PNG murni tanpa browser; JPEG/WebP lewat kanvas bila aktif).
 * Mengembalikan hanya URL http(s) publik yang lolos `isPublicHttpUrl`; URL internal/berbahaya masuk `rejectedUrls`.
 */
export async function decodeQrUrlsFromImage(
  buffer: Buffer,
  mimeType: PosterImageMime,
  opts: QrDecodeOptions = {},
): Promise<QrDecodeResult> {
  // Cabang: PNG -> dekoder native (tanpa browser). Bukan PNG: pakai customNonPngDecoder bila diberikan (tes; method tetap diberi label 'chromium_canvas'), lalu kembalikan kosong bila
  // enableBrowserFallback false, selain itu lewat Chromium. Method hasil Chromium menjadi 'none' bila tidak ada teks sama sekali.
  if (mimeType === 'image/png') {
    const rgba = decodePngRgba(buffer)
    if (!rgba) return { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
    const rawTexts = decodeQrStringsFromRgba(rgba)
    const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
    return { rawTexts, urls, rejectedUrls, method: 'png_native' }
  }

  if (opts.customNonPngDecoder) {
    const rawTexts = await opts.customNonPngDecoder(buffer, mimeType)
    const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
    return { rawTexts, urls, rejectedUrls, method: 'chromium_canvas' }
  }

  if (opts.enableBrowserFallback === false) {
    return { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
  }

  const rawTexts = await decodeNonPngViaChromium(buffer, mimeType)
  const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
  return { rawTexts, urls, rejectedUrls, method: rawTexts.length > 0 ? 'chromium_canvas' : 'none' }
}
