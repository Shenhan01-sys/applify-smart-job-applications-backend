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
const MAX_INFLATED_BYTES = 64 * 1024 * 1024  // batas hasil dekompresi, 64 MiB

// Gambar mentah: lebar, tinggi, dan data piksel berurutan 4 byte per piksel (merah, hijau, biru, alfa), baris demi baris.
export interface RgbaImage {
  width: number  // lebar dalam piksel
  height: number  // tinggi dalam piksel
  data: Uint8Array  // data piksel: merah, hijau, biru, alfa untuk tiap piksel
}

// ============================================================================
// 1. Pure-TS PNG RGBA Decoder (8-bit non-interlaced: Gray, RGB, Palette, GA, RGBA)
// ============================================================================

/**
 * Prediktor Paeth dari spesifikasi PNG (filter jenis 4): dari tiga tetangga (a = kiri, b = atas, c = kiri-atas) pilih yang paling dekat dengan perkiraan p = a + b - c.
 * Urutan seri: a, lalu b, lalu c.
 */
function paethPredictor(a: number, b: number, c: number): number {
  // Prediksi awal: kiri ditambah atas dikurangi kiri atas
  const p = a + b - c
  // Jarak prediksi ke nilai kiri
  const pa = Math.abs(p - a)
  // Jarak prediksi ke nilai atas
  const pb = Math.abs(p - b)
  // Jarak prediksi ke nilai kiri atas
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a  // kiri paling dekat
  if (pb <= pc) return b  // atas paling dekat
  // Kiri atas paling dekat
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
  if (  // tanda tangan PNG: 8 byte pertama harus 89 50 4E 47 0D 0A 1A 0A
    buf[0] !== 0x89 ||  // byte 0x89
    buf[1] !== 0x50 ||  // huruf P
    buf[2] !== 0x4e ||  // huruf N
    buf[3] !== 0x47 ||  // huruf G
    buf[4] !== 0x0d ||  // CR
    buf[5] !== 0x0a ||  // LF
    buf[6] !== 0x1a ||  // Ctrl-Z
    buf[7] !== 0x0a  // LF
  ) {
    // Bukan PNG
    return null
  }

  // Variabel yang diisi dari chunk IHDR. colorType -1 = belum terbaca. idatChunks menampung potongan data piksel (PNG boleh memecah data dalam banyak chunk IDAT).
  let width = 0
  // Tinggi gambar
  let height = 0
  // Kedalaman bit per kanal
  let bitDepth = 0
  // Tipe warna PNG (0 abu-abu, 2 RGB, 3 palet, 4 abu-abu dan alfa, 6 RGBA)
  let colorType = -1
  // Penanda interlace (0 = tidak)
  let interlace = 0
  // Palet warna bila ada
  let palette: Buffer | null = null
  // Potongan data piksel terkompresi
  const idatChunks: Buffer[] = []

  // Setiap chunk PNG: 4 byte panjang (big-endian), 4 byte jenis (ASCII), data, 4 byte CRC. Penelusuran mulai setelah 8 byte tanda tangan, selama sisa byte cukup untuk satu bingkai chunk (12 byte).
  let offset = 8
  while (offset + 12 <= buf.length) {  // baca potongan PNG satu per satu: 4 byte panjang, 4 byte tipe, data, 4 byte CRC
    // Panjang data potongan
    const length = buf.readUInt32BE(offset)
    // Tipe potongan
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    // Awal data potongan
    const dataStart = offset + 8
    // Akhir data potongan
    const dataEnd = dataStart + length
    // Chunk menjorok keluar dari berkas (panjang di header lebih besar dari sisa berkas) -> berkas rusak atau dipalsukan.
    if (dataEnd + 4 > buf.length) return null

    // IHDR memuat: lebar, tinggi, kedalaman bit, jenis warna, metode kompresi, metode filter, interlace. Hanya dipakai bila dimensi positif dan tidak melebihi MAX_QR_IMAGE_DIMENSION,
    // kompresi dan filter bernilai 0 (satu-satunya nilai di spesifikasi), tanpa interlace, dan 8 bit per kanal.
    if (type === 'IHDR' && length >= 13) {
      // Lebar
      width = buf.readUInt32BE(dataStart)
      // Tinggi
      height = buf.readUInt32BE(dataStart + 4)
      // Kedalaman bit
      bitDepth = buf[dataStart + 8]
      // Tipe warna
      colorType = buf[dataStart + 9]
      // Metode kompresi
      const compression = buf[dataStart + 10]
      // Metode filter
      const filter = buf[dataStart + 11]
      // Interlace
      interlace = buf[dataStart + 12]
      if (  // tolak bila ukuran tidak wajar, melebihi batas, atau format yang tidak didukung
        width <= 0 ||  // lebar harus positif
        height <= 0 ||  // tinggi harus positif
        width > MAX_QR_IMAGE_DIMENSION ||  // lebar tidak melebihi batas
        height > MAX_QR_IMAGE_DIMENSION ||  // tinggi tidak melebihi batas
        compression !== 0 ||  // hanya kompresi deflate standar
        filter !== 0 ||  // hanya filter standar
        interlace !== 0 ||  // tanpa interlace
        bitDepth !== 8  // hanya 8 bit per kanal
      ) {
        // Format tidak didukung
        return null
      }
    } else if (type === 'PLTE') {  // potongan palet warna
      // Simpan palet
      palette = buf.subarray(dataStart, dataEnd)
    } else if (type === 'IDAT') {  // potongan data piksel
      // Kumpulkan data piksel
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {  // potongan penutup
      // Selesai membaca
      break
    }
    // Lompat ke chunk berikutnya: akhir data ditambah 4 byte CRC (tidak diverifikasi).
    // Lompat ke potongan berikutnya (sesudah CRC)
    offset = dataEnd + 4
  }

  // Tanpa ukuran atau tanpa data: tidak valid
  if (width === 0 || height === 0 || idatChunks.length === 0) return null

  // Jumlah kanal per piksel menurut jenis warna PNG: 0 abu-abu = 1, 2 RGB = 3, 3 palet = 1 (indeks ke palet), 4 abu-abu+alfa = 2, 6 RGBA = 4. Jenis lain -> 0 -> ditolak. Jenis palet wajib punya chunk PLTE.
  // Jumlah kanal per piksel menurut tipe warna
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0
  if (channels === 0) return null  // tipe warna tidak dikenal
  if (colorType === 3 && !palette) return null  // tipe palet tanpa palet

  // inflateSync membuka kompresi deflate secara sinkron. maxOutputLength membatasi hasil (MAX_INFLATED_BYTES) sehingga zip bomb melempar galat dan fungsi mengembalikan null.
  let inflated: Buffer
  try {  // buka kompresi deflate dengan batas ukuran keluaran
    // Gabungkan semua potongan lalu buka dengan batas ukuran
    inflated = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_INFLATED_BYTES })
  } catch {  // data rusak atau melebihi batas
    // Gagal
    return null
  }

  // stride = byte per baris tanpa byte filter. Setiap baris di data terbuka diawali 1 byte jenis filter, jadi data minimal berukuran tinggi x (stride + 1).
  // Jumlah byte per baris piksel
  const stride = width * channels
  if (inflated.length < height * (stride + 1)) return null  // data kurang dari yang dibutuhkan

  // Pembalikan filter PNG per byte. Untuk tiap byte: a = byte di kiri (satu piksel sebelumnya, jaraknya bpp byte), b = byte di atas, c = byte kiri-atas; di luar gambar bernilai 0.
  // Filter 0 = tanpa filter, 1 = Sub (tambah a), 2 = Up (tambah b), 3 = Average (tambah rata-rata a dan b, `>> 1` = bagi dua dibulatkan ke bawah), 4 = Paeth (tambah prediktor Paeth).
  // `& 0xff` menjaga hasil tetap satu byte (menyambung dari 255 ke 0). Jenis filter lain -> null. Karena kedalaman selalu 8 bit, jarak ke piksel sebelumnya sama dengan jumlah kanal (bpp).
  const recon = new Uint8Array(height * stride)
  // Byte per piksel sama dengan jumlah kanal
  const bpp = channels
  // Rekonstruksi tiap baris: balikkan filter PNG
  for (let y = 0; y < height; y++) {
    // Tipe filter baris ini (byte pertama baris)
    const filterType = inflated[y * (stride + 1)]
    // Awal data baris di sumber
    const srcOff = y * (stride + 1) + 1
    // Awal baris di hasil
    const dstOff = y * stride
    // Tiap byte dalam baris
    for (let x = 0; x < stride; x++) {
      // Byte mentah
      const raw = inflated[srcOff + x]
      // Piksel di kiri (0 di tepi)
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0
      // Piksel di atas (0 di baris pertama)
      const b = y > 0 ? recon[dstOff - stride + x] : 0
      // Piksel kiri atas
      const c = x >= bpp && y > 0 ? recon[dstOff - stride + x - bpp] : 0
      // Nilai awal tanpa filter
      let val = raw
      if (filterType === 1) val = (raw + a) & 0xff  // filter 1, Sub: tambah piksel kiri
      else if (filterType === 2) val = (raw + b) & 0xff  // filter 2, Up: tambah piksel atas
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 0xff  // filter 3, Average: tambah rata-rata kiri dan atas
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 0xff  // filter 4, Paeth: tambah prediktor Paeth
      else if (filterType !== 0) return null  // tipe filter tidak dikenal: gagal
      // Simpan hasil
      recon[dstOff + x] = val
    }
  }

  // Ubah ke RGBA: i = nomor piksel, p = posisi tulis di rgba (4 byte per piksel). RGBA disalin langsung; RGB diberi alfa 255; abu-abu disalin ke tiga kanal warna dengan alfa 255;
  // abu-abu+alfa memakai kanal kedua sebagai alfa; palet mencari tiga byte warna di palet (nilai kosong dianggap 0).
  // Hasil dalam format RGBA
  const rgba = new Uint8Array(width * height * 4)
  // Ubah tiap piksel ke RGBA
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (colorType === 6) {  // sudah RGBA: salin
      // Merah
      rgba[p] = recon[p]
      // Hijau
      rgba[p + 1] = recon[p + 1]
      // Biru
      rgba[p + 2] = recon[p + 2]
      // Alfa
      rgba[p + 3] = recon[p + 3]
    } else if (colorType === 2) {  // RGB: alfa penuh
      // Awal piksel di sumber
      const s = i * 3
      // Merah
      rgba[p] = recon[s]
      // Hijau
      rgba[p + 1] = recon[s + 1]
      // Biru
      rgba[p + 2] = recon[s + 2]
      // Alfa penuh (255)
      rgba[p + 3] = 255
    } else if (colorType === 0) {  // abu-abu satu kanal
      // Nilai abu-abu
      const g = recon[i]
      // Merah
      rgba[p] = g
      // Hijau
      rgba[p + 1] = g
      // Biru
      rgba[p + 2] = g
      // Alfa penuh
      rgba[p + 3] = 255
    } else if (colorType === 4) {  // abu-abu dan alfa
      // Nilai abu-abu
      const g = recon[i * 2]
      // Merah
      rgba[p] = g
      // Hijau
      rgba[p + 1] = g
      // Biru
      rgba[p + 2] = g
      // Alfa dari kanal kedua
      rgba[p + 3] = recon[i * 2 + 1]
    } else if (colorType === 3 && palette) {  // palet warna
      // Indeks warna di palet (3 byte per warna)
      const idx = recon[i] * 3
      // Merah
      rgba[p] = palette[idx] ?? 0
      // Hijau
      rgba[p + 1] = palette[idx + 1] ?? 0
      // Biru
      rgba[p + 2] = palette[idx + 2] ?? 0
      // Alfa penuh
      rgba[p + 3] = 255
    }
  }

  // Kembalikan gambar RGBA
  return { width, height, data: rgba }
}

// ============================================================================
// 2. GF(256) Reed-Solomon Error Correction (primitive polynomial 0x11d)
// ============================================================================

// GF(256) = medan hingga berisi 256 elemen (satu byte). Penjumlahan dan pengurangan sama dengan XOR. Perkalian dipercepat dengan tabel eksponen (GF_EXP) dan logaritma (GF_LOG)
// terhadap elemen primitif 2 dan polinomial primitif 0x11d (x^8 + x^4 + x^3 + x^2 + 1), polinomial yang dipakai standar QR. GF_EXP berukuran 512 (dua kali putaran) supaya penjumlahan dua log
// tidak perlu dimodulo 255. Blok kurung kurawal yang berdiri sendiri di bawah hanya membatasi cakupan variabel x dan i saat tabel diisi.
const GF_EXP = new Uint8Array(512)
// Tabel logaritma GF(256)
const GF_LOG = new Uint8Array(256)
{  // blok untuk mengisi tabel eksponen dan logaritma
  // Nilai awal pangkat
  let x = 1
  // Isi 255 pangkat pertama
  for (let i = 0; i < 255; i++) {
    // Eksponen ke logaritma
    GF_EXP[i] = x
    // Logaritma ke eksponen
    GF_LOG[x] = i
    // Kalikan dengan 2
    x <<= 1
    // Reduksi dengan polinomial 0x11D bila melebihi 8 bit
    if (x & 0x100) x ^= 0x11d
  }
  // Perpanjang tabel eksponen agar perkalian tidak perlu modulo
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

/**
 * Perkalian di GF(256): nol bila salah satunya nol, selain itu GF_EXP[log a + log b].
 */
function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0  // nol dikali apa pun nol
  // Jumlahkan logaritma lalu ambil eksponennya
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

/**
 * Kebalikan perkalian di GF(256): a x gfInv(a) = 1. Untuk a = 0 tidak ada kebalikan; fungsi mengembalikan 0 (pemanggil menolak pembagi nol sendiri).
 */
function gfInv(a: number): number {
  if (a === 0) return 0  // nol tidak punya kebalikan
  // Kebalikan: eksponen dari 255 dikurangi logaritma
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
  // Jumlah kata sandi (data ditambah koreksi)
  const n = codewords.length
  // Jumlah kata sandi data
  const dataLen = n - ecCount
  if (dataLen <= 0) return null  // tidak ada data: gagal

  // Salinan untuk dikoreksi
  const msg = new Uint8Array(codewords)
  // Sindrom ke-i = polinomial pesan dievaluasi di alfa pangkat i dengan cara Horner (setiap langkah: hasil dikali alfa^i lalu XOR byte berikutnya). Pesan tanpa galat memberi semua sindrom 0.
  const syndromes = new Uint8Array(ecCount)
  // Ada galat atau tidak
  let hasError = false
  // Hitung syndrome: evaluasi polinomial pesan di tiap akar generator
  for (let i = 0; i < ecCount; i++) {
    // Nilai evaluasi
    let evalVal = 0
    // Metode Horner
    for (let j = 0; j < n; j++) {
      // Kalikan lalu tambahkan byte pesan
      evalVal = gfMul(evalVal, GF_EXP[i]) ^ msg[j]
    }
    // Simpan syndrome
    syndromes[i] = evalVal
    // Syndrome tidak nol berarti ada galat
    if (evalVal !== 0) hasError = true
  }
  if (!hasError) return msg.subarray(0, dataLen)  // tanpa galat: kembalikan data apa adanya

  // Berlekamp-Massey membangun polinomial lokasi galat errLoc secara bertahap dari sindrom. delta = selisih prediksi; bila bukan nol, polinomial diperbarui.
  // Berlekamp-Massey algorithm
  let errLoc = [1]
  // Polinomial lokasi galat lama (Berlekamp-Massey)
  let oldLoc = [1]
  // Iterasi Berlekamp-Massey untuk mencari polinomial lokasi galat
  for (let i = 0; i < ecCount; i++) {
    // Selisih (discrepancy)
    let delta = syndromes[i]
    // Hitung selisih dari koefisien dan syndrome
    for (let j = 1; j < errLoc.length; j++) {
      // Tambahkan hasil kali
      delta ^= gfMul(errLoc[errLoc.length - 1 - j], syndromes[i - j])
    }
    // Geser polinomial lama
    oldLoc.push(0)
    if (delta !== 0) {  // ada selisih: perbarui polinomial
      if (oldLoc.length > errLoc.length) {  // polinomial lama lebih panjang: tukar
        // Polinomial baru dari polinomial lama dikali selisih
        const newLoc = oldLoc.map((c) => gfMul(c, delta))
        // Polinomial lama jadi polinomial saat ini dibagi selisih
        oldLoc = errLoc.map((c) => gfMul(c, gfInv(delta)))
        // Pasang polinomial baru
        errLoc = newLoc
      }
      // Skala
      const scale = delta
      // Selisih panjang
      const diff = errLoc.length - oldLoc.length
      // Tambahkan polinomial lama ke polinomial saat ini
      for (let j = 0; j < oldLoc.length; j++) {
        // Tambahkan hasil kali
        errLoc[j + diff] ^= gfMul(oldLoc[j], scale)
      }
    }
  }
  // Buang koefisien nol di depan
  while (errLoc.length > 0 && errLoc[0] === 0) errLoc.shift()
  // Jumlah galat
  const errCount = errLoc.length - 1
  // Derajat polinomial = jumlah galat. Nol atau terlalu banyak (lebih dari setengah ecCount) -> tidak bisa diperbaiki.
  if (errCount <= 0 || errCount * 2 > ecCount) return null  // tidak ada galat bisa dilokasi atau terlalu banyak: gagal

  // Chien search = coba setiap posisi byte; posisi yang membuat polinomial lokasi bernilai nol adalah posisi galat. Jumlah akar harus sama dengan jumlah galat, kalau tidak -> null.
  // Chien search: find error powers p in 0..n-1 where Lambda(alpha^-p) = 0
  const revLoc = [...errLoc].reverse() // revLoc[0] = 1 (constant term)
  // Cari posisi galat (pencarian Chien)
  const errPowers: number[] = []
  // Coba tiap pangkat
  for (let power = 0; power < n; power++) {
    // Nilai x pangkat negatif
    const xInv = GF_EXP[(255 - power) % 255]
    // Hasil evaluasi
    let acc = 0
    // Pangkat x
    let xPow = 1
    // Evaluasi polinomial lokasi di titik itu
    for (let j = 0; j < revLoc.length; j++) {
      // Tambahkan suku
      acc ^= gfMul(revLoc[j], xPow)
      // Naikkan pangkat
      xPow = gfMul(xPow, xInv)
    }
    if (acc === 0) errPowers.push(power)  // akar ditemukan: posisi galat
  }
  if (errPowers.length !== errCount) return null  // jumlah akar harus sama dengan jumlah galat

  // Forney = menghitung besar galat di tiap posisi dari polinomial omega (sindrom x polinomial lokasi) dan turunan formal polinomial lokasi. Besar galat di-XOR ke byte yang salah.
  // Forney algorithm: Omega(z) = S(z) * Lambda(z) mod z^ecCount; for b=0, e = X * Omega(X^-1) / Lambda'(X^-1)
  const omega = new Uint8Array(ecCount)
  // Polinomial evaluator galat (omega)
  for (let i = 0; i < ecCount; i++) {
    // Jumlah
    let sum = 0
    // Hitung koefisien omega
    for (let j = 0; j < revLoc.length && j <= i; j++) {
      // Tambahkan suku
      sum ^= gfMul(revLoc[j], syndromes[i - j])
    }
    // Simpan koefisien
    omega[i] = sum
  }

  // Hitung besar tiap galat (rumus Forney)
  for (const power of errPowers) {
    // Posisi byte yang salah
    const pos = n - 1 - power
    // Nilai lokasi galat
    const xVal = GF_EXP[power % 255]
    // Kebalikan nilai lokasi
    const xInv = GF_EXP[(255 - power) % 255]
    // Evaluate Omega(xInv)
    let num = 0
    // Pangkat awal
    let xPow = 1
    // Hitung pembilang
    for (let i = 0; i < ecCount; i++) {
      // Tambahkan suku
      num ^= gfMul(omega[i], xPow)
      // Naikkan pangkat
      xPow = gfMul(xPow, xInv)
    }
    // Formal derivative Lambda'(xInv) in GF(2^8): odd terms revLoc[1] + revLoc[3]*xInv^2 + ...
    let den = 0
    // Pangkat ganjil awal
    let xOdd = 1
    // Kuadrat kebalikan
    const xInv2 = gfMul(xInv, xInv)
    // Hitung penyebut dari suku berpangkat ganjil
    for (let i = 1; i < revLoc.length; i += 2) {
      // Tambahkan suku
      den ^= gfMul(revLoc[i], xOdd)
      // Naikkan pangkat
      xOdd = gfMul(xOdd, xInv2)
    }
    if (den === 0) return null  // penyebut nol: gagal
    // Besar galat
    const mag = gfMul(xVal, gfMul(num, gfInv(den)))
    // Koreksi byte yang salah
    msg[pos] ^= mag
  }

  // Pemeriksaan akhir: setelah dikoreksi semua sindrom harus nol. Bila tidak, perbaikan dianggap gagal (mencegah hasil palsu dari blok yang terlalu rusak).
  // Re-verify syndromes = 0
  // Verifikasi: hitung ulang syndrome pada pesan yang sudah dikoreksi
  for (let i = 0; i < ecCount; i++) {
    // Nilai evaluasi
    let evalVal = 0
    // Tiap byte
    for (let j = 0; j < n; j++) {
      // Metode Horner
      evalVal = gfMul(evalVal, GF_EXP[i]) ^ msg[j]
    }
    if (evalVal !== 0) return null  // masih ada galat: koreksi gagal
  }
  // Kembalikan data tanpa byte koreksi
  return msg.subarray(0, dataLen)
}

// ============================================================================
// 3. QR Tables (Versions 1..10, EC levels: 0=M, 1=L, 2=H, 3=Q per format bits)
// ============================================================================

// Spesifikasi koreksi galat satu tingkat: ecPerBlock = byte pemulih per blok; blocks = daftar [jumlah blok, byte data per blok]. Versi besar memecah data jadi beberapa blok yang bisa berbeda ukuran.
interface EcSpec {
  ecPerBlock: number  // jumlah byte koreksi per blok
  blocks: Array<[count: number, dataCodewords: number]>  // daftar blok: jumlah blok dan jumlah byte data per blok
}

// Tabel dari standar QR (ISO/IEC 18004) versi 1 sampai 10. Kunci luar = versi, kunci dalam = kode tingkat koreksi dari informasi format (0 = M, 1 = L, 2 = H, 3 = Q).
// Contoh pemeriksaan: versi 1 tingkat L = 7 byte pemulih + 19 byte data = 26 byte total, sesuai standar.
// Keyed by version (1..10), then format EC bits (1=L, 0=M, 3=Q, 2=H)
const QR_EC_TABLE: Record<number, Record<number, EcSpec>> = {  // tabel jumlah blok dan byte koreksi menurut versi dan tingkat koreksi (kunci tingkat: 1 = L, 0 = M, 3 = Q, 2 = H)
  1: {  // versi 1
    1: { ecPerBlock: 7, blocks: [[1, 19]] },  // tingkat L: 7 byte koreksi per blok, 1 blok berisi 19 byte data
    0: { ecPerBlock: 10, blocks: [[1, 16]] },  // tingkat M: 10 byte koreksi per blok, 1 blok berisi 16 byte data
    3: { ecPerBlock: 13, blocks: [[1, 13]] },  // tingkat Q: 13 byte koreksi per blok, 1 blok berisi 13 byte data
    2: { ecPerBlock: 17, blocks: [[1, 9]] },  // tingkat H: 17 byte koreksi per blok, 1 blok berisi 9 byte data
  },
  2: {  // versi 2
    1: { ecPerBlock: 10, blocks: [[1, 34]] },  // tingkat L: 10 byte koreksi per blok, 1 blok berisi 34 byte data
    0: { ecPerBlock: 16, blocks: [[1, 28]] },  // tingkat M: 16 byte koreksi per blok, 1 blok berisi 28 byte data
    3: { ecPerBlock: 22, blocks: [[1, 22]] },  // tingkat Q: 22 byte koreksi per blok, 1 blok berisi 22 byte data
    2: { ecPerBlock: 28, blocks: [[1, 16]] },  // tingkat H: 28 byte koreksi per blok, 1 blok berisi 16 byte data
  },
  3: {  // versi 3
    1: { ecPerBlock: 15, blocks: [[1, 55]] },  // tingkat L: 15 byte koreksi per blok, 1 blok berisi 55 byte data
    0: { ecPerBlock: 26, blocks: [[1, 44]] },  // tingkat M: 26 byte koreksi per blok, 1 blok berisi 44 byte data
    3: { ecPerBlock: 18, blocks: [[2, 17]] },  // tingkat Q: 18 byte koreksi per blok, 2 blok berisi 17 byte data
    2: { ecPerBlock: 22, blocks: [[2, 13]] },  // tingkat H: 22 byte koreksi per blok, 2 blok berisi 13 byte data
  },
  4: {  // versi 4
    1: { ecPerBlock: 20, blocks: [[1, 80]] },  // tingkat L: 20 byte koreksi per blok, 1 blok berisi 80 byte data
    0: { ecPerBlock: 18, blocks: [[2, 32]] },  // tingkat M: 18 byte koreksi per blok, 2 blok berisi 32 byte data
    3: { ecPerBlock: 26, blocks: [[2, 24]] },  // tingkat Q: 26 byte koreksi per blok, 2 blok berisi 24 byte data
    2: { ecPerBlock: 16, blocks: [[4, 9]] },  // tingkat H: 16 byte koreksi per blok, 4 blok berisi 9 byte data
  },
  5: {  // versi 5
    1: { ecPerBlock: 26, blocks: [[1, 108]] },  // tingkat L: 26 byte koreksi per blok, 1 blok berisi 108 byte data
    0: { ecPerBlock: 24, blocks: [[2, 43]] },  // tingkat M: 24 byte koreksi per blok, 2 blok berisi 43 byte data
    3: { ecPerBlock: 18, blocks: [[2, 15], [2, 16]] },  // tingkat Q: 18 byte koreksi per blok, 2 blok berisi 15 byte data dan 2 blok berisi 16 byte data
    2: { ecPerBlock: 22, blocks: [[2, 11], [2, 12]] },  // tingkat H: 22 byte koreksi per blok, 2 blok berisi 11 byte data dan 2 blok berisi 12 byte data
  },
  6: {  // versi 6
    1: { ecPerBlock: 18, blocks: [[2, 68]] },  // tingkat L: 18 byte koreksi per blok, 2 blok berisi 68 byte data
    0: { ecPerBlock: 16, blocks: [[4, 27]] },  // tingkat M: 16 byte koreksi per blok, 4 blok berisi 27 byte data
    3: { ecPerBlock: 24, blocks: [[4, 19]] },  // tingkat Q: 24 byte koreksi per blok, 4 blok berisi 19 byte data
    2: { ecPerBlock: 28, blocks: [[4, 15]] },  // tingkat H: 28 byte koreksi per blok, 4 blok berisi 15 byte data
  },
  7: {  // versi 7
    1: { ecPerBlock: 20, blocks: [[2, 78]] },  // tingkat L: 20 byte koreksi per blok, 2 blok berisi 78 byte data
    0: { ecPerBlock: 18, blocks: [[4, 31]] },  // tingkat M: 18 byte koreksi per blok, 4 blok berisi 31 byte data
    3: { ecPerBlock: 18, blocks: [[2, 14], [4, 15]] },  // tingkat Q: 18 byte koreksi per blok, 2 blok berisi 14 byte data dan 4 blok berisi 15 byte data
    2: { ecPerBlock: 26, blocks: [[4, 13], [1, 14]] },  // tingkat H: 26 byte koreksi per blok, 4 blok berisi 13 byte data dan 1 blok berisi 14 byte data
  },
  8: {  // versi 8
    1: { ecPerBlock: 24, blocks: [[2, 97]] },  // tingkat L: 24 byte koreksi per blok, 2 blok berisi 97 byte data
    0: { ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },  // tingkat M: 22 byte koreksi per blok, 2 blok berisi 38 byte data dan 2 blok berisi 39 byte data
    3: { ecPerBlock: 22, blocks: [[4, 18], [2, 19]] },  // tingkat Q: 22 byte koreksi per blok, 4 blok berisi 18 byte data dan 2 blok berisi 19 byte data
    2: { ecPerBlock: 26, blocks: [[4, 14], [2, 15]] },  // tingkat H: 26 byte koreksi per blok, 4 blok berisi 14 byte data dan 2 blok berisi 15 byte data
  },
  9: {  // versi 9
    1: { ecPerBlock: 30, blocks: [[2, 116]] },  // tingkat L: 30 byte koreksi per blok, 2 blok berisi 116 byte data
    0: { ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },  // tingkat M: 22 byte koreksi per blok, 3 blok berisi 36 byte data dan 2 blok berisi 37 byte data
    3: { ecPerBlock: 20, blocks: [[4, 16], [4, 17]] },  // tingkat Q: 20 byte koreksi per blok, 4 blok berisi 16 byte data dan 4 blok berisi 17 byte data
    2: { ecPerBlock: 24, blocks: [[4, 12], [4, 13]] },  // tingkat H: 24 byte koreksi per blok, 4 blok berisi 12 byte data dan 4 blok berisi 13 byte data
  },
  10: {  // versi 10
    1: { ecPerBlock: 18, blocks: [[2, 68], [2, 69]] },  // tingkat L: 18 byte koreksi per blok, 2 blok berisi 68 byte data dan 2 blok berisi 69 byte data
    0: { ecPerBlock: 26, blocks: [[4, 43], [1, 44]] },  // tingkat M: 26 byte koreksi per blok, 4 blok berisi 43 byte data dan 1 blok berisi 44 byte data
    3: { ecPerBlock: 24, blocks: [[6, 19], [2, 20]] },  // tingkat Q: 24 byte koreksi per blok, 6 blok berisi 19 byte data dan 2 blok berisi 20 byte data
    2: { ecPerBlock: 28, blocks: [[6, 15], [2, 16]] },  // tingkat H: 28 byte koreksi per blok, 6 blok berisi 15 byte data dan 2 blok berisi 16 byte data
  },
}

// Koordinat pusat pola penyelaras (alignment pattern) per versi; baris dan kolom dari daftar ini saling disilangkan. Versi 1 tidak punya. Dipakai buildFunctionMask untuk melewati modul bukan-data.
const ALIGNMENT_CENTERS: Record<number, number[]> = {
  1: [],  // versi 1: tanpa pola perataan
  2: [6, 18],  // versi 2: koordinat pusat pola perataan 6, 18
  3: [6, 22],  // versi 3: koordinat pusat pola perataan 6, 22
  4: [6, 26],  // versi 4: koordinat pusat pola perataan 6, 26
  5: [6, 30],  // versi 5: koordinat pusat pola perataan 6, 30
  6: [6, 34],  // versi 6: koordinat pusat pola perataan 6, 34
  7: [6, 22, 38],  // versi 7: koordinat pusat pola perataan 6, 22, 38
  8: [6, 24, 42],  // versi 8: koordinat pusat pola perataan 6, 24, 42
  9: [6, 26, 46],  // versi 9: koordinat pusat pola perataan 6, 26, 46
  10: [6, 28, 50],  // versi 10: koordinat pusat pola perataan 6, 28, 50
}

// Informasi format = 5 bit data (2 bit tingkat koreksi + 3 bit mask) + 10 bit pemeriksa BCH, lalu di-XOR dengan 0x5412 agar tidak pernah semua nol. Tabel ini dihitung sekali untuk semua 32 kemungkinan.
// 32 valid 15-bit format strings (already XORed with 0x5412), indexed by 5-bit data (ec<<3 | mask)
const FORMAT_MASK = 0x5412
const VALID_FORMAT_CODES: number[] = Array.from({ length: 32 }, (_, data) => {  // daftar 32 kode format yang sah (5 bit data ditambah 10 bit koreksi BCH, lalu XOR dengan pola)
  // Pembagian polinomial BCH(15,5) dengan pembangkit 0x537: geser data 10 bit ke kiri, lalu untuk bit 14 sampai 10 yang bernilai 1, XOR dengan pembangkit yang digeser. Sisanya menjadi 10 bit pemeriksa.
  // Mulai dari 5 bit data digeser 10 bit
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {  // hitung 10 bit koreksi dengan polinomial 0x537
    // Kurangi polinomial generator di posisi bit yang menyala
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10)
  }
  // Gabungkan data dan koreksi lalu XOR dengan pola
  return ((data << 10) | rem) ^ FORMAT_MASK
})

/**
 * Menghitung jumlah bit bernilai 1 pada 15 bit terendah (jarak Hamming bila dipakai setelah XOR). `v &= v - 1` menghapus satu bit 1 tiap putaran.
 */
function popcount15(n: number): number {
  // Pencacah bit
  let c = 0
  // Ambil 15 bit
  let v = n & 0x7fff
  while (v) {  // ulang selama masih ada bit menyala
    // Hapus bit menyala paling rendah
    v &= v - 1
    // Tambah hitungan
    c++
  }
  // Kembalikan jumlah bit menyala
  return c
}

/**
 * Membaca informasi format (tingkat koreksi dan mask) dari dua salinan 15 bit di QR.
 * Parameter: raw1, raw2 (dua salinan). Nilai kembali: { ecBits, mask } atau null. Dicari kode valid yang paling dekat (selisih bit paling sedikit) dengan salah satu salinan; hanya yang selisihnya 3 bit atau kurang
 * diterima (bestDist mulai 4), sesuai kemampuan koreksi kode BCH ini. Index terbaik: bit atas = tingkat koreksi, 3 bit bawah = nomor mask.
 */
function decodeFormatInfo(raw1: number, raw2: number): { ecBits: number; mask: number } | null {
  // Jarak terkecil yang diterima: paling banyak 3 bit berbeda
  let bestDist = 4
  // Indeks kode terbaik
  let bestIdx = -1
  for (let i = 0; i < 32; i++) {  // bandingkan dengan 32 kode yang sah
    // Kode sah ke-i
    const code = VALID_FORMAT_CODES[i]
    // Jarak ke salinan pertama informasi format
    const d1 = popcount15(raw1 ^ code)
    // Jarak ke salinan kedua
    const d2 = popcount15(raw2 ^ code)
    // Pakai jarak terkecil dari dua salinan
    const d = Math.min(d1, d2)
    if (d < bestDist) {  // lebih dekat dari yang terbaik
      // Simpan jarak
      bestDist = d
      // Simpan indeks
      bestIdx = i
    }
  }
  if (bestIdx < 0) return null  // tidak ada kode yang cukup dekat: gagal
  // Bit tingkat koreksi dan nomor mask dari indeks kode
  return { ecBits: (bestIdx >> 3) & 3, mask: bestIdx & 7 }
}

/**
 * Pola mask QR (8 jenis, ISO/IEC 18004). Mengembalikan true bila modul pada baris r dan kolom c harus dibalik (XOR 1) saat membuka mask. Mask dipakai penyandi QR untuk menghindari pola gelap-terang yang sulit dipindai.
 */
function applyMaskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {  // pilih rumus mask
    case 0: return (r + c) % 2 === 0  // mask 0: (baris + kolom) genap
    case 1: return r % 2 === 0  // mask 1: baris genap
    case 2: return c % 3 === 0  // mask 2: kolom habis dibagi 3
    case 3: return (r + c) % 3 === 0  // mask 3: (baris + kolom) habis dibagi 3
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0  // mask 4
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0  // mask 5
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0  // mask 6
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0  // mask 7
    default: return false  // nomor mask tidak dikenal
  }
}

/**
 * Menandai modul "fungsi" (penanda sudut, pemisah, area format, garis penentu waktu, pola penyelaras, info versi) yang bukan data. Nilai kembali: larik size x size berisi 1 untuk modul fungsi.
 * Modul data adalah sisanya; dekoder hanya membaca modul yang bernilai 0 di sini.
 */
function buildFunctionMask(version: number, size: number): Uint8Array {
  // Peta modul fungsi (penanda sudut, pola waktu, pola perataan, informasi versi) yang bukan data
  const fn = new Uint8Array(size * size)
  // Tandai persegi panjang sebagai modul fungsi
  const markRect = (r0: number, c0: number, h: number, w: number) => {
    for (let r = Math.max(0, r0); r < Math.min(size, r0 + h); r++) {  // tiap baris dalam persegi panjang
      for (let c = Math.max(0, c0); c < Math.min(size, c0 + w); c++) {  // tiap kolom
        // Tandai modul
        fn[r * size + c] = 1
      }
    }
  }
  // Finders + separators + format info areas
  markRect(0, 0, 9, 9)  // penanda sudut kiri atas beserta pemisah dan informasi format
  markRect(0, size - 8, 9, 8)  // penanda sudut kanan atas
  markRect(size - 8, 0, 8, 9)  // penanda sudut kiri bawah
  // Timing patterns
  for (let i = 0; i < size; i++) {  // pola waktu (baris dan kolom ke-6)
    // Baris pola waktu
    fn[6 * size + i] = 1
    // Kolom pola waktu
    fn[i * size + 6] = 1
  }
  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] ?? []
  for (const cr of centers) {  // tiap pusat pola perataan
    for (const cc of centers) {  // pasangan baris dan kolom
      // Pola penyelaras yang bertabrakan dengan tiga penanda sudut (kiri-atas, kanan-atas, kiri-bawah) tidak ada pada QR, jadi dilewati.
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8)) continue  // lewati yang bertumpuk dengan penanda sudut
      // Tandai pola perataan 5 x 5
      markRect(cr - 2, cc - 2, 5, 5)
    }
  }
  // Version info (version >= 7)
  if (version >= 7) {
    // Informasi versi kanan atas
    markRect(0, size - 11, 6, 3)
    // Informasi versi kiri bawah
    markRect(size - 11, 0, 3, 6)
  }
  // Kembalikan peta
  return fn
}

// 45 karakter mode alfanumerik QR, berurutan sesuai standar. Dua karakter dikodekan sebagai satu angka 11 bit = 45 x indeks pertama + indeks kedua.
const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'  // karakter yang dikenal mode alfanumerik

/**
 * Membaca aliran bit data QR menjadi teks.
 * Parameter: bytes (byte data setelah koreksi), version (menentukan lebar kolom panjang). Nilai kembali: teks UTF-8, atau null bila kosong atau rusak.
 * Setiap segmen diawali 4 bit mode: 1 = angka, 2 = alfanumerik, 4 = byte, 7 = ECI (penetapan penyandian; hanya dibaca dan diabaikan), 0 = penutup. Mode lain (misalnya Kanji) -> null.
 * Lebar kolom jumlah karakter bergantung versi: byte 8 bit (versi 1-9) atau 16 bit, alfanumerik 9 atau 11 bit, angka 10 atau 12 bit.
 * Catatan: semua byte hasil dibaca sebagai UTF-8. Untuk URL (ASCII) ini aman; standar QR memakai ISO-8859-1 secara bawaan, jadi huruf bukan-ASCII bisa salah baca (dugaan, tidak diuji di sini).
 */
function decodeDataBitstream(bytes: Uint8Array, version: number): string | null {
  // Posisi bit saat ini
  let bitPos = 0
  // Total bit
  const totalBits = bytes.length * 8
  // readBits(count) membaca count bit mulai dari bitPos (bit paling berarti dulu) dan memajukan bitPos; mengembalikan null bila data habis.
  const readBits = (count: number): number | null => {
    if (bitPos + count > totalBits) return null  // tidak cukup bit: gagal
    // Nilai hasil
    let v = 0
    // Baca bit satu per satu
    for (let i = 0; i < count; i++) {
      // Indeks byte
      const byteIdx = bitPos >> 3
      // Indeks bit dalam byte (dari kiri)
      const bitIdx = 7 - (bitPos & 7)
      // Tambahkan bit
      v = (v << 1) | ((bytes[byteIdx] >> bitIdx) & 1)
      // Maju satu bit
      bitPos++
    }
    // Kembalikan nilai
    return v
  }

  // Byte hasil
  const outBytes: number[] = []
  while (bitPos + 4 <= totalBits) {  // baca segmen sampai bit habis
    // Indikator mode segmen (4 bit)
    const mode = readBits(4)
    if (mode === null || mode === 0) break  // mode tidak terbaca atau penanda akhir: berhenti
    if (mode === 4) {  // mode 4: byte
      // Mode byte: tiap karakter 8 bit, langsung dimasukkan sebagai byte.
      // Byte mode
      const lenBits = version <= 9 ? 8 : 16
      // Jumlah karakter
      const count = readBits(lenBits)
      if (count === null) return null  // panjang tidak terbaca: gagal
      // Baca tiap byte
      for (let i = 0; i < count; i++) {
        // Satu byte
        const b = readBits(8)
        if (b === null) return null  // tidak cukup bit: gagal
        // Simpan byte
        outBytes.push(b)
      }
    } else if (mode === 2) {  // mode 2: alfanumerik
      // Mode alfanumerik: dua karakter per 11 bit (pair / 45 dan pair % 45 adalah dua indeks), sisa satu karakter memakai 6 bit.
      // Alphanumeric mode
      const lenBits = version <= 9 ? 9 : 11
      // Jumlah karakter
      const count = readBits(lenBits)
      if (count === null) return null  // panjang tidak terbaca: gagal
      // Sisa karakter
      let rem = count
      while (rem >= 2) {  // tiap dua karakter dikodekan dalam 11 bit
        // Nilai 11 bit
        const pair = readBits(11)
        if (pair === null) return null  // tidak terbaca: gagal
        // Karakter pertama (nilai dibagi 45)
        const c1 = ALPHANUMERIC_CHARS[Math.floor(pair / 45)]
        // Karakter kedua (sisa bagi 45)
        const c2 = ALPHANUMERIC_CHARS[pair % 45]
        if (!c1 || !c2) return null  // indeks di luar tabel: gagal
        // Simpan kedua karakter
        outBytes.push(c1.charCodeAt(0), c2.charCodeAt(0))
        // Kurangi dua
        rem -= 2
      }
      if (rem === 1) {  // sisa satu karakter dikodekan dalam 6 bit
        // Nilai 6 bit
        const single = readBits(6)
        if (single === null || !ALPHANUMERIC_CHARS[single]) return null  // tidak valid: gagal
        // Simpan karakter
        outBytes.push(ALPHANUMERIC_CHARS[single].charCodeAt(0))
      }
    } else if (mode === 1) {  // mode 1: angka
      // Mode angka: tiga digit per 10 bit (nilai harus di bawah 1000), sisa dua digit per 7 bit (di bawah 100), sisa satu digit per 4 bit (di bawah 10). padStart menambah angka 0 di depan.
      // Numeric mode
      const lenBits = version <= 9 ? 10 : 12
      // Jumlah digit
      const count = readBits(lenBits)
      if (count === null) return null  // panjang tidak terbaca: gagal
      // Sisa digit
      let rem = count
      while (rem >= 3) {  // tiap tiga digit dikodekan dalam 10 bit
        // Nilai 10 bit
        const v = readBits(10)
        if (v === null || v >= 1000) return null  // tidak valid: gagal
        // Simpan tiga digit
        for (const ch of String(v).padStart(3, '0')) outBytes.push(ch.charCodeAt(0))
        // Kurangi tiga
        rem -= 3
      }
      if (rem === 2) {  // sisa dua digit dikodekan dalam 7 bit
        // Nilai 7 bit
        const v = readBits(7)
        if (v === null || v >= 100) return null  // tidak valid: gagal
        // Simpan dua digit
        for (const ch of String(v).padStart(2, '0')) outBytes.push(ch.charCodeAt(0))
      } else if (rem === 1) {  // sisa satu digit dikodekan dalam 4 bit
        // Nilai 4 bit
        const v = readBits(4)
        if (v === null || v >= 10) return null  // tidak valid: gagal
        // Simpan satu digit
        outBytes.push(String(v).charCodeAt(0))
      }
    } else if (mode === 7) {  // mode 7: ECI (penanda pengodean karakter)
      // ECI hanya dibaca 8 bit lalu diabaikan; dekoder tidak berpindah penyandian.
      // ECI assignment: skip 1 byte assignment number (UTF-8 = 26)
      const eci = readBits(8)
      if (eci === null) return null  // tidak terbaca: gagal
    } else {  // mode lain (kanji dan sebagainya) tidak didukung
      // Gagal
      return null
    }
  }

  if (outBytes.length === 0) return null  // tidak ada data: gagal
  // Ubah byte menjadi teks UTF-8
  return Buffer.from(outBytes).toString('utf8').trim() || null
}

/** Dekode matriks modul biner `size x size` (1=gelap, 0=terang) yang sudah berorientasi normal. */
export function decodeQrMatrix(matrix: Uint8Array, size: number): string | null {
  // Ukuran QR = 17 + 4 x versi modul per sisi. Hanya versi bulat 1 sampai 10 yang didukung.
  const version = (size - 17) / 4
  if (!Number.isInteger(version) || version < 1 || version > 10) return null  // versi di luar 1 sampai 10: tidak didukung
  // Tabel koreksi galat untuk versi ini
  const ecTable = QR_EC_TABLE[version]
  if (!ecTable) return null  // tidak ada tabel: gagal

  // bitAt(r, c) = nilai modul di baris r kolom c (1 = gelap), diambil bit terendahnya.
  const bitAt = (r: number, c: number) => matrix[r * size + c] & 1

  // Informasi format tersimpan dua kali di QR: salinan 1 melingkari penanda sudut kiri-atas, salinan 2 terbelah di kiri-bawah dan kanan-atas. Daftar koordinat di bawah menunjuk 15 modul tiap salinan,
  // dibaca dengan bit paling berarti lebih dulu.
  // Read copy 1 of format info (MSB first: bits 14..0)
  const f1Coords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],  // koordinat modul salinan pertama informasi format (sekitar penanda kiri atas)
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],  // lanjutan koordinat salinan pertama
  ]
  // Koordinat modul salinan kedua informasi format (di dekat penanda lain)
  const f2Coords: Array<[number, number]> = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],  // bagian di bawah penanda kiri atas
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],  // bagian di sebelah kanan penanda kiri atas
  ]
  // Bit salinan pertama
  let raw1 = 0
  // Bit salinan kedua
  let raw2 = 0
  for (let i = 0; i < 15; i++) {  // baca 15 bit tiap salinan
    // Salinan pertama
    raw1 = (raw1 << 1) | bitAt(f1Coords[i][0], f1Coords[i][1])
    // Salinan kedua
    raw2 = (raw2 << 1) | bitAt(f2Coords[i][0], f2Coords[i][1])
  }
  // Dari dua salinan didapat tingkat koreksi dan nomor mask; kegagalan membaca format berarti QR tidak bisa didekode.
  const fmt = decodeFormatInfo(raw1, raw2)
  if (!fmt) return null  // informasi format tidak terbaca: gagal
  // Spesifikasi blok untuk tingkat koreksi yang terbaca
  const spec = ecTable[fmt.ecBits]
  if (!spec) return null  // tingkat tidak ada di tabel: gagal

  // Pembacaan modul data: kolom dibaca berpasangan dari kanan ke kiri, zig-zag naik lalu turun bergantian, sambil melewati modul fungsi dan kolom garis penentu waktu (kolom 6).
  // Tiap bit di-unmask (XOR bila mask berlaku di posisi itu), lalu delapan bit disusun menjadi satu byte (codeword).
  const fnMask = buildFunctionMask(version, size)
  // Kata sandi mentah dalam urutan pembacaan
  const rawCodewords: number[] = []
  // Byte yang sedang dibentuk
  let currentByte = 0
  // Jumlah bit dalam byte itu
  let bitsInByte = 0
  // Arah pembacaan: mulai dari bawah ke atas
  let upward = true

  for (let col = size - 1; col > 0; col -= 2) {  // baca dua kolom sekaligus dari kanan ke kiri, naik turun bergantian
    if (col === 6) col-- // Skip vertical timing column
    for (let step = 0; step < size; step++) {  // tiap baris dalam arah saat ini
      // Baris menurut arah
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {  // dua kolom dalam pasangan
        // Kolom
        const c = col - dx
        if (fnMask[r * size + c]) continue  // modul fungsi dilewati
        // Bit modul
        let bit = bitAt(r, c)
        // Balik bit bila mask menyalakan posisi ini
        if (applyMaskBit(fmt.mask, r, c)) bit ^= 1
        // Tambahkan bit ke byte
        currentByte = (currentByte << 1) | bit
        // Hitung bit
        bitsInByte++
        if (bitsInByte === 8) {  // byte penuh
          // Simpan byte
          rawCodewords.push(currentByte)
          // Mulai byte baru
          currentByte = 0
          // Reset hitungan
          bitsInByte = 0
        }
      }
    }
    // Balik arah
    upward = !upward
  }

  // QR menyisipkan byte dari beberapa blok secara bergantian (interleave): pertama byte data ke-0 tiap blok, ke-1 tiap blok, dst., lalu byte pemulih dengan pola sama. Bagian ini mengembalikannya ke tiap blok.
  // De-interleave blocks
  // Daftar panjang data tiap blok
  const blockSpecs: number[] = []
  for (const [count, dataLen] of spec.blocks) {  // tiap kelompok blok
    // Tambahkan panjang data sebanyak jumlah blok
    for (let i = 0; i < count; i++) blockSpecs.push(dataLen)
  }
  // Jumlah blok
  const numBlocks = blockSpecs.length
  // Total byte data
  const totalData = blockSpecs.reduce((a, b) => a + b, 0)
  // Total byte yang diharapkan
  const totalExpected = totalData + numBlocks * spec.ecPerBlock
  if (rawCodewords.length < totalExpected) return null  // jumlah byte kurang: gagal

  // Siapkan tiap blok (data ditambah koreksi)
  const blocks = blockSpecs.map((dLen) => new Uint8Array(dLen + spec.ecPerBlock))
  // Panjang data blok terbesar
  const maxDataLen = Math.max(...blockSpecs)
  // Penunjuk ke kata sandi mentah
  let ptr = 0
  for (let col = 0; col < maxDataLen; col++) {  // kata sandi data diselang-seling antar blok
    // Tiap blok
    for (let b = 0; b < numBlocks; b++) {
      // Masukkan byte data bila blok ini masih punya
      if (col < blockSpecs[b]) blocks[b][col] = rawCodewords[ptr++]
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {  // lalu byte koreksi juga diselang-seling
    // Tiap blok
    for (let b = 0; b < numBlocks; b++) {
      // Masukkan byte koreksi
      blocks[b][blockSpecs[b] + col] = rawCodewords[ptr++]
    }
  }

  // Tiap blok diperbaiki dengan Reed-Solomon, lalu semua byte data digabung berurutan dan dibaca sebagai aliran bit. Satu blok yang gagal diperbaiki membatalkan seluruh QR.
  const correctedData = new Uint8Array(totalData)
  // Posisi tulis hasil
  let outOff = 0
  for (let b = 0; b < numBlocks; b++) {  // koreksi tiap blok dengan Reed-Solomon
    // Koreksi blok
    const corrected = rsCorrectBlock(blocks[b], spec.ecPerBlock)
    if (!corrected) return null  // blok tidak bisa dikoreksi: gagal
    // Salin data hasil koreksi
    correctedData.set(corrected, outOff)
    // Geser posisi tulis
    outOff += corrected.length
  }

  // Terjemahkan aliran bit data menjadi teks
  return decodeDataBitstream(correctedData, version)
}

// ============================================================================
// 4. Finder Pattern Localization & Grid Sampling on Grayscale / RGBA Images
// ============================================================================

// Satu kandidat pusat penanda sudut (finder pattern, kotak 7x7 modul di tiga sudut QR): posisi x dan y, perkiraan ukuran satu modul (moduleSize), dan berapa kali kandidat ini ditemukan (count).
interface FinderCenter {
  x: number  // koordinat x pusat penanda
  y: number  // koordinat y pusat penanda
  moduleSize: number  // perkiraan ukuran satu modul
  count: number  // berapa kali ditemukan (makin sering makin dapat dipercaya)
}

/**
 * Memeriksa apakah lima panjang deret berselang-seling (gelap, terang, gelap, terang, gelap) berperbandingan 1:1:3:1:1, ciri penanda sudut QR.
 * Parameter: counts (lima panjang). Nilai kembali: perkiraan ukuran satu modul (total / 7), atau 0 bila tidak cocok. Toleransi 55 persen dari satu modul (dan tiga kali lipatnya untuk bagian tengah).
 */
function matchesFinderRatio(counts: number[]): number {
  // Jumlah lima potongan garis
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (total < 7) return 0  // terlalu kecil untuk penanda sudut
  // Ukuran satu modul = total dibagi 7
  const unit = total / 7
  // Toleransi variasi
  const maxVar = unit * 0.55
  if (  // rasio penanda sudut 1:1:3:1:1
    Math.abs(counts[0] - unit) < maxVar &&  // potongan 1 satu modul
    Math.abs(counts[1] - unit) < maxVar &&  // potongan 2 satu modul
    Math.abs(counts[2] - 3 * unit) < 3 * maxVar &&  // potongan 3 tiga modul
    Math.abs(counts[3] - unit) < maxVar &&  // potongan 4 satu modul
    Math.abs(counts[4] - unit) < maxVar  // potongan 5 satu modul
  ) {
    // Cocok: kembalikan ukuran modul
    return unit
  }
  // Tidak cocok
  return 0
}

/**
 * Memastikan kandidat penanda sudut dari pemindaian horizontal juga berperbandingan 1:1:3:1:1 secara vertikal di kolom yang sama (pencegah salah deteksi).
 * Parameter: bin (gambar biner), w dan h (ukuran), cx dan cy (titik tengah kandidat), expectedUnit (ukuran modul dari pemindaian horizontal).
 * Nilai kembali: { y pusat vertikal, unit } atau null. Panjang tiap deret dibatasi (maxRun) supaya garis vertikal panjang pada gambar buatan tidak membuat fungsi menelusuri seluruh tinggi gambar.
 */
function verifyVerticalFinder(
  bin: Uint8Array,  // gambar biner (1 = gelap)
  w: number,  // lebar
  h: number,  // tinggi
  cx: number,  // koordinat x pusat
  cy: number,  // koordinat y pusat
  expectedUnit: number,  // ukuran modul yang diharapkan
): { y: number; unit: number } | null {  // hasil: pusat vertikal dan ukuran modul, atau null
  // Titik tengah dibulatkan
  const ix = Math.round(cx)
  // Titik tengah dibulatkan
  const iy = Math.round(cy)
  if (ix < 0 || ix >= w || iy < 0 || iy >= h || bin[iy * w + ix] !== 1) return null  // di luar gambar atau bukan piksel gelap: gagal

  // Satu run di kolom ini tidak mungkin lebih panjang dari beberapa modul. Dibatasi supaya gambar buatan
  // (garis vertikal panjang) tidak membuat tiap kandidat menelusuri seluruh tinggi gambar.
  // Panjang maksimal satu potongan
  const maxRun = Math.ceil(expectedUnit * 5) + 2
  // Posisi vertikal saat ini
  let y = iy
  // Tanda bahwa potongan terlalu panjang
  let overflow = false
  // Hitung panjang potongan warna tertentu ke atas atau ke bawah
  const run = (step: 1 | -1, color: 0 | 1): number => {
    // Hitungan
    let n = 0
    while (y >= 0 && y < h && bin[y * w + ix] === color && n <= maxRun) {  // selama warna sama dan belum melebihi batas
      // Tambah hitungan
      n++
      // Geser posisi
      y += step
    }
    if (n > maxRun) overflow = true  // terlalu panjang: bukan penanda sudut
    // Kembalikan hitungan
    return n
  }

  // Lima potongan sepanjang garis vertikal
  const counts = [0, 0, 0, 0, 0]
  // `run` menelusuri piksel searah step selama warnanya sama, mengisi counts; y adalah penunjuk bersama yang berpindah. Dari titik tengah dihitung deret gelap tengah, terang, dan gelap ke atas, lalu ke bawah.
  // Walk up from center black
  // Potongan tengah (gelap) ke atas
  counts[2] += run(-1, 1)
  // Potongan putih ke atas
  counts[1] += run(-1, 0)
  // Potongan gelap luar ke atas
  counts[0] += run(-1, 1)
  // Walk down from center black
  // Mulai ke bawah dari piksel di bawah titik tengah
  y = iy + 1
  // Potongan tengah ke bawah
  counts[2] += run(1, 1)
  // Potongan putih ke bawah
  counts[3] += run(1, 0)
  // Potongan gelap luar ke bawah
  counts[4] += run(1, 1)
  if (overflow) return null  // ada potongan yang terlalu panjang: gagal

  // Cocokkan rasio 1:1:3:1:1
  const unit = matchesFinderRatio(counts)
  if (unit <= 0) return null  // tidak cocok: gagal
  if (Math.abs(unit - expectedUnit) > Math.max(1.5, expectedUnit * 0.45)) return null  // ukuran modul vertikal berbeda jauh dari horizontal: gagal
  // Titik tengah vertikal = posisi akhir penelusuran ke bawah dikurangi dua deret terakhir dan setengah deret tengah.
  // Pusat vertikal penanda
  const centerY = y - counts[4] - counts[3] - counts[2] / 2
  // Kembalikan pusat dan ukuran modul
  return { y: centerY, unit }
}

/**
 * Mengubah satu wilayah gambar RGBA menjadi biner (1 = gelap, 0 = terang).
 * Parameter: rgba, imgW (lebar gambar penuh), rx, ry, rw, rh (kotak wilayah). Nilai kembali: larik rw x rh berisi 0 atau 1.
 * Piksel transparan digabung dengan latar putih; kecerahan dihitung dengan bobot 0,299 merah + 0,587 hijau + 0,114 biru (rumus luminans standar); ambang = titik tengah antara kecerahan terendah dan tertinggi di wilayah itu.
 * Kelemahan: satu ambang untuk seluruh wilayah, jadi foto dengan pencahayaan tidak merata bisa gagal (keterbatasan desain, bukan galat).
 */
function binarizeRegion(rgba: Uint8Array, imgW: number, rx: number, ry: number, rw: number, rh: number): Uint8Array {
  // Gambar abu-abu
  const gray = new Uint8Array(rw * rh)
  // Kecerahan terendah
  let minL = 255
  // Kecerahan tertinggi
  let maxL = 0
  for (let y = 0; y < rh; y++) {  // tiap baris dalam wilayah
    for (let x = 0; x < rw; x++) {  // tiap kolom
      // Posisi piksel di data RGBA
      const p = ((ry + y) * imgW + (rx + x)) * 4
      // Alfa dari 0 sampai 1
      const a = rgba[p + 3] / 255
      // Composite transparent pixels over white background
      const r = rgba[p] * a + 255 * (1 - a)  // campur dengan latar putih sesuai alfa
      // Hijau
      const g = rgba[p + 1] * a + 255 * (1 - a)
      // Biru
      const b = rgba[p + 2] * a + 255 * (1 - a)
      // Kecerahan menurut bobot luminans
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
      // Simpan
      gray[y * rw + x] = lum
      // Perbarui nilai terendah
      if (lum < minL) minL = lum
      // Perbarui nilai tertinggi
      if (lum > maxL) maxL = lum
    }
  }
  // Ambang: titik tengah antara terendah dan tertinggi
  const thresh = Math.round((minL + maxL) / 2)
  // Gambar biner hasil
  const bin = new Uint8Array(rw * rh)
  for (let i = 0; i < gray.length; i++) {  // tiap piksel
    // Gelap bila di bawah ambang
    bin[i] = gray[i] < thresh ? 1 : 0
  }
  // Kembalikan gambar biner
  return bin
}

/** Batas kandidat pusat finder yang disimpan. Pola kotak-kotak buatan bisa menghasilkan ratusan ribu kecocokan. */
const MAX_FINDER_CANDIDATES = 64
/** Anggaran waktu pemindaian QR per gambar (ms). Poster asli selesai dalam puluhan milidetik. */
export const QR_SCAN_BUDGET_MS = 1000

/** Tambah kandidat; bila penuh, buang kandidat dengan hitungan terendah (finder asli terkumpul di banyak baris). */
function addFinderCandidate(centers: FinderCenter[], cand: FinderCenter): void {
  if (centers.length < MAX_FINDER_CANDIDATES) {  // masih ada tempat: tambahkan
    // Tambahkan kandidat
    centers.push(cand)
    // Selesai
    return
  }
  // Cari kandidat yang paling jarang ditemukan
  let lowest = 0
  for (let i = 1; i < centers.length; i++) if (centers[i].count < centers[lowest].count) lowest = i  // geser ke kandidat paling lemah
  // Ganti bila kandidat baru lebih kuat atau sama kuat
  if (centers[lowest].count <= cand.count) centers[lowest] = cand
}

/**
 * Mencari kandidat pusat penanda sudut di gambar biner dengan memindai baris demi baris.
 * Parameter: bin, w, h, deadline (batas waktu dalam milidetik epoch). Nilai kembali: paling banyak 12 kandidat dengan hitungan penemuan tertinggi.
 * Cara kerja: mesin keadaan menghitung deret gelap-terang-gelap-terang-gelap sepanjang baris; saat lima deret lengkap berperbandingan 1:1:3:1:1 dan dikonfirmasi secara vertikal, posisinya dicatat.
 * Kandidat yang berdekatan digabung dengan rata-rata berjalan (count naik). Pemindaian berhenti bila melewati deadline.
 */
function findFinderCenters(bin: Uint8Array, w: number, h: number, deadline: number): FinderCenter[] {
  // Daftar calon pusat penanda sudut
  const centers: FinderCenter[] = []
  // Untuk gambar tinggi (lebih dari 500 piksel) hanya setiap baris kedua yang dipindai; penanda sudut cukup besar sehingga tetap tertangkap.
  // Lewati baris selang-seling pada gambar besar agar lebih cepat
  const rowStep = h > 500 ? 2 : 1

  for (let y = 0; y < h; y += rowStep) {  // pindai tiap baris
    // Cadangan terakhir: gambar buatan tidak boleh menahan proses lebih lama dari anggaran waktu.
    if (Date.now() > deadline) break  // melebihi anggaran waktu: berhenti
    // Lima potongan warna pada baris ini
    const counts = [0, 0, 0, 0, 0]
    // state 0..4 menunjuk deret ke berapa yang sedang dihitung: 0 gelap, 1 terang, 2 gelap, 3 terang, 4 gelap. Piksel gelap setelah deret terang memajukan state; piksel terang setelah deret gelap memajukan state.
    // Keadaan mesin: 0 sampai 4 menunjukkan potongan ke berapa
    let state = 0
    for (let x = 0; x < w; x++) {  // pindai tiap piksel
      // Gelap atau terang
      const dark = bin[y * w + x] === 1
      if (dark) {  // piksel gelap
        // Dari potongan terang ke gelap: maju satu keadaan
        if (state % 2 === 1) state++
        // Tambah panjang potongan gelap
        counts[state]++
      } else {  // piksel terang
        if (state % 2 === 0) {  // sedang di potongan gelap
          if (state === 4) {  // baru selesai potongan gelap kelima: cek rasio
            // Cocokkan rasio 1:1:3:1:1
            const unit = matchesFinderRatio(counts)
            if (unit > 0) {  // cocok
              // Pusat horizontal penanda
              const cx = x - counts[4] - counts[3] - counts[2] / 2
              // Verifikasi secara vertikal
              const v = verifyVerticalFinder(bin, w, h, cx, y, unit)
              if (v) {  // terverifikasi
                // Ukuran modul rata-rata
                const mod = (unit + v.unit) / 2
                // Sudah digabung dengan kandidat lain atau belum
                let merged = false
                // Gabung dengan kandidat yang sudah ada bila jaraknya kurang dari max(8 piksel, 3,5 x ukuran modul): rata-rata berjalan posisi dan ukuran modul, count bertambah.
                for (const fc of centers) {  // cek kandidat yang sudah ada
                  if (Math.hypot(fc.x - cx, fc.y - v.y) <= Math.max(8, mod * 3.5)) {  // berdekatan: dianggap penanda yang sama
                    // Jumlah baru
                    const n = fc.count + 1
                    // Rata-ratakan x
                    fc.x = (fc.x * fc.count + cx) / n
                    // Rata-ratakan y
                    fc.y = (fc.y * fc.count + v.y) / n
                    // Rata-ratakan ukuran modul
                    fc.moduleSize = (fc.moduleSize * fc.count + mod) / n
                    // Perbarui hitungan
                    fc.count = n
                    // Tandai digabung
                    merged = true
                    // Berhenti mencari
                    break
                  }
                }
                if (!merged) addFinderCandidate(centers, { x: cx, y: v.y, moduleSize: mod, count: 1 })  // penanda baru: tambahkan
              }
            }
            // Jendela geser: setelah satu pola diuji (cocok atau tidak), deret ke-3 sampai ke-5 menjadi deret ke-1 sampai ke-3 dan penghitungan dilanjutkan dari deret terang berikutnya.
            counts[0] = counts[2]
            // Geser potongan: potongan 2 jadi 1
            counts[1] = counts[3]
            // Potongan 3 jadi 2
            counts[2] = counts[4]
            // Potongan 4 jadi 3
            counts[3] = 1
            // Potongan 5 kosong
            counts[4] = 0
            // Kembali ke keadaan potongan ke-4
            state = 3
          } else {  // bukan potongan kelima
            // Maju keadaan
            state++
            // Tambah panjang potongan
            counts[state]++
          }
        } else {  // sedang di potongan terang
          // Tambah panjang potongan terang
          counts[state]++
        }
      }
    }
    // Pola yang berakhir tepat di tepi kanan baris tidak terpicu oleh piksel terang berikutnya, jadi diperiksa di sini.
    if (state === 4) {  // baris berakhir saat berada di potongan kelima
      // Cocokkan rasio
      const unit = matchesFinderRatio(counts)
      if (unit > 0) {  // cocok
        // Pusat horizontal
        const cx = w - counts[4] - counts[3] - counts[2] / 2
        // Verifikasi vertikal
        const v = verifyVerticalFinder(bin, w, h, cx, y, unit)
        if (v) {  // terverifikasi
          // Ukuran modul rata-rata
          const mod = (unit + v.unit) / 2
          // Tambahkan kandidat
          addFinderCandidate(centers, { x: cx, y: v.y, moduleSize: mod, count: 1 })
        }
      }
    }
  }

  // Urutkan menurut jumlah temuan dan ambil 12 teratas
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
  // Jarak titik 1 ke 2
  const d12 = Math.hypot(trio[1].x - trio[2].x, trio[1].y - trio[2].y)
  // Jarak titik 0 ke 2
  const d02 = Math.hypot(trio[0].x - trio[2].x, trio[0].y - trio[2].y)

  // Penanda kiri atas
  let tl: FinderCenter
  // Penanda pertama di sudut lain
  let pA: FinderCenter
  // Penanda kedua di sudut lain
  let pB: FinderCenter
  if (d12 >= d01 && d12 >= d02) {  // titik 1 dan 2 paling berjauhan: titik 0 di kiri atas
    // Titik 0 kiri atas
    tl = trio[0]; pA = trio[1]; pB = trio[2]
  } else if (d02 >= d01 && d02 >= d12) {  // titik 0 dan 2 paling berjauhan: titik 1 di kiri atas
    // Titik 1 kiri atas
    tl = trio[1]; pA = trio[0]; pB = trio[2]
  } else {  // titik 0 dan 1 paling berjauhan: titik 2 di kiri atas
    // Titik 2 kiri atas
    tl = trio[2]; pA = trio[0]; pB = trio[1]
  }

  // Cross product determines TR vs BL: in screen coords (x right, y down), (TR - TL) x (BL - TL) > 0
  const cross = (pA.x - tl.x) * (pB.y - tl.y) - (pA.y - tl.y) * (pB.x - tl.x)
  // Penanda kanan atas, ditentukan dari arah putaran
  const tr = cross > 0 ? pA : pB
  // Penanda kiri bawah
  const bl = cross > 0 ? pB : pA

  // Panjang sisi atas
  const legX = Math.hypot(tr.x - tl.x, tr.y - tl.y)
  // Panjang sisi kiri
  const legY = Math.hypot(bl.x - tl.x, bl.y - tl.y)
  // Panjang kaki = jarak kiri-atas ke kanan-atas dan ke kiri-bawah. Dalam QR kedua kaki sama panjang (size - 7 modul), sehingga rasio jauh dari 1 berarti bukan QR.
  if (legX < 14 || legY < 14) return null
  // Rasio kedua sisi
  const ratio = legX / legY
  if (ratio < 0.75 || ratio > 1.33) return null  // tidak mendekati persegi: bukan QR

  // Jarak antar pusat penanda sudut = (jumlah modul per sisi - 7) modul, jadi sisi QR ~ jarak dibagi ukuran modul + 7. Versi = (sisi - 17) / 4, dibulatkan dan dijepit ke 1 sampai 10.
  const avgMod = (tl.moduleSize + tr.moduleSize + bl.moduleSize) / 3
  // Perkiraan jumlah modul per sisi
  const estDim = Math.round((legX + legY) / (2 * avgMod)) + 7
  // Versi dasar (1 sampai 10)
  const baseVersion = Math.max(1, Math.min(10, Math.round((estDim - 17) / 4)))

  // Try nearest version and +/- 1 in case of slight module-size rounding drift
  const versions = [baseVersion, baseVersion - 1, baseVersion + 1].filter((v, i, a) => v >= 1 && v <= 10 && a.indexOf(v) === i)

  for (const v of versions) {  // coba versi dasar dan tetangganya
    // Jumlah modul per sisi
    const size = 17 + 4 * v
    // Vektor satu modul: (kanan-atas - kiri-atas) dibagi (size - 7) untuk arah kolom, (kiri-bawah - kiri-atas) dibagi (size - 7) untuk arah baris.
    const span = size - 7
    // Vektor satu modul ke kanan (x)
    const ux = (tr.x - tl.x) / span
    // Vektor satu modul ke kanan (y)
    const uy = (tr.y - tl.y) / span
    // Vektor satu modul ke bawah (x)
    const vx = (bl.x - tl.x) / span
    // Vektor satu modul ke bawah (y)
    const vy = (bl.y - tl.y) / span

    // Matriks modul hasil pencuplikan
    const matrix = new Uint8Array(size * size)
    // Tanda piksel di luar gambar
    let outOfBounds = false
    for (let r = 0; r < size; r++) {  // tiap baris modul
      for (let c = 0; c < size; c++) {  // tiap kolom modul
        // Pusat modul (r, c) = kiri-atas + (c - 3) x vektor kolom + (r - 3) x vektor baris; pusat penanda sudut kiri-atas berada di modul (3, 3). Diambil piksel terdekat (dibulatkan).
        // Posisi x piksel untuk modul ini
        const sx = Math.round(tl.x + (c - 3) * ux + (r - 3) * vx)
        // Posisi y piksel untuk modul ini
        const sy = Math.round(tl.y + (c - 3) * uy + (r - 3) * vy)
        if (sx < 0 || sx >= w || sy < 0 || sy >= h) {  // di luar gambar
          // Tandai
          outOfBounds = true
          // Berhenti
          break
        }
        // Salin nilai modul
        matrix[r * size + c] = bin[sy * w + sx]
      }
      // Berhenti bila sudah di luar gambar
      if (outOfBounds) break
    }
    if (outOfBounds) continue  // di luar gambar: coba versi lain

    // Terjemahkan matriks menjadi teks
    const decoded = decodeQrMatrix(matrix, size)
    // Berhasil: kembalikan teks
    if (decoded) return decoded
  }
  // Tidak ada versi yang berhasil
  return null
}

/** Memindai seluruh gambar RGBA dan sub-wilayah (4 kuadran + tengah) untuk mendeteksi 0..N kode QR. */
export function decodeQrStringsFromRgba(image: RgbaImage): string[] {
  // Ambil lebar, tinggi, dan data piksel
  const { width, height, data } = image
  if (width < 21 || height < 21 || data.length < width * height * 4) return []  // gambar terlalu kecil atau data kurang: tidak ada hasil

  // Wilayah yang dipindai: gambar utuh; bila lebar dan tinggi minimal 200, ditambah empat kuadran supaya QR kecil di sudut poster lebih mudah ketemu (ambang biner dihitung per wilayah).
  const regions: Array<[number, number, number, number]> = [[0, 0, width, height]]
  if (width >= 200 && height >= 200) {  // gambar cukup besar untuk dipindai per kuadran juga
    // Setengah lebar
    const hw = Math.floor(width / 2)
    // Setengah tinggi
    const hh = Math.floor(height / 2)
    // 4 kuadran dengan sedikit overlap agar QR di dekat garis tengah tetap utuh
    // Catatan: hw (setengah lebar) selalu lebih kecil dari 60 persen lebar, sehingga Math.min selalu memilih hw dan kuadran sebenarnya tidak tumpang tindih. Komentar di atas menyebut "sedikit overlap",
    // jadi kemungkinan maksud penulis memakai Math.max (dugaan; perilaku sekarang tetap berjalan karena wilayah gambar utuh juga dipindai).
    const ow = Math.min(hw, Math.floor(width * 0.6))
    // Tinggi kuadran
    const oh = Math.min(hh, Math.floor(height * 0.6))
    // Tambahkan kuadran kiri atas, kanan atas, kiri bawah, dan kanan bawah yang saling tumpang tindih
    regions.push(
      [0, 0, ow, oh],  // kiri atas
      [width - ow, 0, ow, oh],  // kanan atas
      [0, height - oh, ow, oh],  // kiri bawah
      [width - ow, height - oh, ow, oh],  // kanan bawah
    )
  }

  // Set menampung teks QR unik. deadline = batas waktu total pemindaian (QR_SCAN_BUDGET_MS) sehingga gambar buatan tidak menahan proses.
  // Hasil unik
  const found = new Set<string>()
  // Batas waktu pemindaian
  const deadline = Date.now() + QR_SCAN_BUDGET_MS
  for (const [rx, ry, rw, rh] of regions) {  // pindai tiap wilayah
    if (Date.now() > deadline) break  // melebihi anggaran waktu: berhenti
    // Ubah wilayah ke gambar biner
    const bin = binarizeRegion(data, width, rx, ry, rw, rh)
    // Cari calon penanda sudut
    const centers = findFinderCenters(bin, rw, rh, deadline)
    if (centers.length < 3) continue  // kurang dari tiga penanda: tidak ada kode QR
    // Coba semua kombinasi tiga dari maksimal 8 kandidat teratas (paling banyak 56 kombinasi); tiap kombinasi dicoba didekode.
    for (let i = 0; i < centers.length && i < 8; i++) {  // coba tiap kombinasi tiga penanda (paling banyak 8 kandidat teratas)
      for (let j = i + 1; j < centers.length && j < 8; j++) {  // pasangan kedua
        for (let k = j + 1; k < centers.length && k < 8; k++) {  // pasangan ketiga
          // Coba terjemahkan
          const text = tryDecodeFromThreeFinders(bin, rw, rh, [centers[i], centers[j], centers[k]])
          // Simpan hasil
          if (text) found.add(text)
        }
      }
    }
    // Bila gambar utuh sudah menghasilkan QR dan gambar kecil (kurang dari 400 piksel di kedua sisi), kuadran tidak perlu dipindai lagi.
    if (found.size > 0 && rx === 0 && ry === 0 && rw === width && rh === height) {  // kode ditemukan di seluruh gambar
      // Sudah dapat hasil dari gambar utuh; lanjutkan kuadran hanya bila gambar besar berpotensi punya QR lain.
      if (width < 400 && height < 400) break
    }
  }
  // Kembalikan daftar teks unik
  return [...found]
}

// ============================================================================
// 5. Optional Chromium Canvas Fallback for JPEG / WebP (concurrency capped to 1)
// ============================================================================

// Pembatas konkurensi Chromium: activeQrBrowser = jumlah dekode yang sedang jalan (maksimal 1), qrBrowserQueue = daftar pemanggil yang menunggu (maksimal MAX_QR_BROWSER_WAITING).
let activeQrBrowser = 0
// Antrean penunggu slot browser
const qrBrowserQueue: Array<() => void> = []
/** Antrean tunggu Chromium dibatasi: permintaan ke-(N+1) langsung dilewati (hasil QR kosong) alih-alih menumpuk gambar 5 MB di memori. */
export const MAX_QR_BROWSER_WAITING = 2
/** Batas waktu total satu dekode lewat Chromium (peluncuran + render + pembacaan piksel). */
export const QR_BROWSER_TIMEOUT_MS = 20_000
/** Batas dimensi gambar JPEG/WebP yang boleh dibuka Chromium (hindari gambar raksasa yang memboroskan memori). */
export const MAX_QR_BROWSER_SIDE = 12_000
export const MAX_QR_BROWSER_PIXELS = 50_000_000  // batas total piksel gambar untuk browser

/**
 * Menjalankan fungsi fn hanya bila ada slot Chromium; selebihnya antre atau dilewati.
 * Parameter: fn (pekerjaan), fallback (nilai bila antrean penuh). Nilai kembali: hasil fn, atau fallback.
 * Cara kerja: bila sudah ada satu yang berjalan, pemanggil baru menunggu di antrean; bila antrean sudah berisi MAX_QR_BROWSER_WAITING, langsung mengembalikan fallback (hasil QR kosong) agar gambar besar tidak menumpuk di memori.
 * Blok finally mengurangi penghitung lalu membangunkan pemanggil berikutnya. Karena JavaScript berjalan satu utas, penghitung ini aman tanpa kunci khusus.
 */
async function withQrBrowserSlot<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  if (activeQrBrowser >= 1) {  // sudah ada satu proses browser berjalan
    if (qrBrowserQueue.length >= MAX_QR_BROWSER_WAITING) return fallback  // antrean penuh: pakai nilai cadangan
    // Tunggu giliran
    await new Promise<void>((resolve) => qrBrowserQueue.push(resolve))
  }
  // Ambil slot
  activeQrBrowser++
  try {  // jalankan pekerjaan
    // Hasil pekerjaan
    return await fn()
  } finally {  // apa pun hasilnya, lepaskan slot
    // Lepaskan slot
    activeQrBrowser--
    // Ambil penunggu berikutnya
    const next = qrBrowserQueue.shift()
    // Bangunkan penunggu itu
    if (next) next()
  }
}

/**
 * Baca lebar x tinggi dari header JPEG atau WebP tanpa mendekode piksel. null bila header tidak bisa dibaca
 * (gambar seperti itu tidak dibuka di Chromium).
 */
export function peekImageDimensions(buf: Buffer, mimeType: PosterImageMime): { width: number; height: number } | null {
  try {  // baca ukuran gambar tanpa membukanya penuh
    if (mimeType === 'image/jpeg') {  // JPEG
      // Penelusuran segmen JPEG mulai setelah penanda SOI (2 byte). Setiap segmen diawali 0xFF dan kode penanda. Penanda tanpa panjang (SOI, TEM, RST0-RST7) dilompati; byte 0xFF pengisi dilewati.
      // Segmen SOF (kode 0xC0-0xCF kecuali 0xC4 = tabel Huffman, 0xC8 = cadangan, 0xCC = tabel aritmetika) memuat tinggi lalu lebar (masing-masing 2 byte big-endian) pada offset 5 dan 7 dari penanda.
      // Mulai setelah penanda awal berkas (2 byte)
      let off = 2
      while (off + 9 < buf.length) {  // telusuri segmen JPEG
        if (buf[off] !== 0xff) {  // bukan penanda: maju satu byte
          // Maju
          off++
          // Lanjut
          continue
        }
        // Kode penanda
        const marker = buf[off + 1]
        if (marker === 0xff) {  // byte pengisi
          // Maju
          off++
          // Lanjut
          continue
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {  // penanda tanpa isi
          // Lompat dua byte
          off += 2
          // Lanjut
          continue
        }
        // Panjang segmen
        const len = buf.readUInt16BE(off + 2)
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc  // penanda awal bingkai (SOF) yang memuat ukuran
        if (isSof) return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }  // SOF ditemukan: ambil tinggi dan lebar
        if (len < 2) return null  // panjang tidak valid: gagal
        // Lompat ke segmen berikutnya
        off += 2 + len
      }
      // Tidak ada penanda ukuran
      return null
    }
    if (mimeType === 'image/webp') {  // WebP
      // WebP berupa wadah RIFF; 4 byte pada offset 12 menyebut jenis: "VP8X" (diperluas; lebar-1 dan tinggi-1 masing-masing 3 byte little-endian), "VP8L" (lossless; lebar-1 dan tinggi-1 masing-masing 14 bit setelah byte tanda 0x2F),
      // "VP8 " (lossy; setelah kode awal bingkai 9D 01 2A, lebar dan tinggi masing-masing 14 bit). Jenis lain -> null.
      const kind = buf.subarray(12, 16).toString('ascii')
      if (kind === 'VP8X' && buf.length >= 30) return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }  // format VP8X: ukuran 24 bit
      if (kind === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {  // format VP8L: ukuran 14 bit per sisi
        // Baca 32 bit
        const bits = buf.readUInt32LE(21)
        // Lebar dan tinggi
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
      }
      if (kind === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {  // format VP8 biasa
        // Lebar dan tinggi
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      // Format tidak dikenal
      return null
    }
  } catch {  // berkas terpotong atau rusak
    // Tidak diketahui
    return null
  }
  // Jenis lain
  return null
}

/**
 * Apakah gambar JPEG/WebP cukup kecil untuk dibuka di Chromium: dimensinya terbaca, tiap sisi paling banyak MAX_QR_BROWSER_SIDE, dan total piksel paling banyak MAX_QR_BROWSER_PIXELS.
 * Header yang tidak terbaca (null) berarti ditolak, supaya gambar raksasa atau rusak tidak membuat Chromium memakan memori.
 */
export function isBrowserDecodableSize(buf: Buffer, mimeType: PosterImageMime): boolean {
  // Baca ukuran
  const dim = peekImageDimensions(buf, mimeType)
  if (!dim || dim.width < 1 || dim.height < 1) return false  // ukuran tidak terbaca atau tidak valid
  // Aman bila tiap sisi dan total piksel di bawah batas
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
  if (process.env.QR_BROWSER_DECODER === 'false') return []  // dinonaktifkan lewat pengaturan
  if (!isBrowserDecodableSize(buffer, mimeType)) return []  // ukuran terlalu besar: tidak dibuka di browser
  // Jalankan dalam satu slot browser
  return withQrBrowserSlot(async () => {
    // Browser yang dibuka
    let browser: any = null
    try {  // jaga agar browser selalu ditutup
      // import() dinamis = modul playwright baru dimuat saat jalur ini benar-benar dipakai, sehingga backend tidak menanggung biaya muat bila semua gambar PNG.
      // Muat Playwright saat dibutuhkan
      const { chromium } = await import('playwright')
      // Luncurkan Chromium tanpa tampilan dengan batas waktu
      browser = await chromium.launch(chromiumLaunchOptions({ headless: true, timeout: QR_BROWSER_TIMEOUT_MS }))
      // Konteks baru
      const context = await browser.newContext()
      // Halaman baru
      const page = await context.newPage()
      // Gambar sebagai data URL
      const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`
      // Fungsi di dalam page.evaluate berjalan DI DALAM Chromium (bukan di Node), jadi hanya bisa memakai API peramban (Image, canvas, BarcodeDetector); hasilnya dikirim kembali sebagai data biasa (rgba diubah ke Array biasa).
      // Jalankan di dalam halaman: muat gambar dan baca pikselnya lewat kanvas
      const evaluation = page.evaluate(async (src: string) => {
        // Elemen gambar
        const img = new Image()
        // Sumber gambar
        img.src = src
        await new Promise<void>((resolve, reject) => {  // tunggu gambar selesai dimuat
          img.onload = () => resolve()  // berhasil
          img.onerror = () => reject(new Error('img load failed'))  // gagal
        })
        // Skala agar sisi terpanjang paling besar 1400 piksel
        const scale = Math.min(1, 1400 / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
        // Lebar kanvas
        const w = Math.max(1, Math.round(img.naturalWidth * scale))
        // Tinggi kanvas
        const h = Math.max(1, Math.round(img.naturalHeight * scale))
        // Kanvas
        const canvas = document.createElement('canvas')
        // Lebar
        canvas.width = w
        // Tinggi
        canvas.height = h
        // Konteks 2D
        const ctx = canvas.getContext('2d')
        if (!ctx) return { barcodeTexts: [] as string[], width: 0, height: 0, rgba: [] as number[] }  // tidak tersedia: hasil kosong
        // Gambar digambar ke kanvas
        ctx.drawImage(img, 0, 0, w, h)
        // Teks dari pendeteksi bawaan browser
        const barcodeTexts: string[] = []
        try {  // coba pendeteksi bawaan (BarcodeDetector) bila ada
          // BarcodeDetector adalah API pendeteksi barcode bawaan sebagian peramban; tidak selalu tersedia (cek keberadaannya dulu). Galatnya diabaikan karena dekoder murni masih menjadi cadangan.
          const Detector = (globalThis as any).BarcodeDetector
          if (Detector) {  // pendeteksi tersedia
            // Buat pendeteksi untuk kode QR
            const det = new Detector({ formats: ['qr_code'] })
            // Deteksi
            const codes = await det.detect(canvas)
            for (const c of codes ?? []) {  // tiap kode
              // Simpan teks
              if (typeof c?.rawValue === 'string' && c.rawValue.trim()) barcodeTexts.push(c.rawValue.trim())
            }
          }
        } catch {}  // pendeteksi tidak tersedia atau gagal: lanjut dengan piksel
        // Ambil piksel kanvas
        const imgData = ctx.getImageData(0, 0, w, h)
        // Kembalikan teks dan piksel
        return { barcodeTexts, width: w, height: h, rgba: Array.from(imgData.data) }
      }, dataUrl)  // data gambar dikirim ke halaman
      // Pola batas waktu: Promise.race antara evaluasi dan promise yang menolak setelah QR_BROWSER_TIMEOUT_MS. Timer selalu dibersihkan di finally agar tidak menahan proses Node tetap hidup.
      // Penghitung waktu
      let timer: NodeJS.Timeout | undefined
      // Janji yang gagal bila waktu habis
      const timeout = new Promise<never>((_, reject) => {
        // Tolak bila melebihi batas
        timer = setTimeout(() => reject(new Error('qr browser timeout')), QR_BROWSER_TIMEOUT_MS)
      })
      // Hasil dari halaman
      let extracted: Awaited<typeof evaluation>
      try {  // tunggu hasil atau batas waktu
        // Mana yang selesai lebih dulu
        extracted = await Promise.race([evaluation, timeout])
      } finally {  // bersihkan
        // Hentikan penghitung waktu
        if (timer) clearTimeout(timer)
        // Bila batas waktu menang, browser ditutup di finally luar dan evaluasi yang tertinggal ditolak; jangan jadi unhandled.
        // Cegah galat tak tertangani bila evaluasi selesai setelah timeout
        evaluation.catch(() => {})
      }

      // Gabungkan teks dari BarcodeDetector dengan hasil dekoder murni terhadap piksel yang sama (Set membuang duplikat).
      // Teks dari pendeteksi bawaan
      const results = new Set<string>(extracted.barcodeTexts)
      if (extracted.width >= 21 && extracted.height >= 21 && extracted.rgba.length >= extracted.width * extracted.height * 4) {  // gambar valid dan data cukup
        // Jalankan pemindai murni pada piksel
        const fromPure = decodeQrStringsFromRgba({
          width: extracted.width,  // lebar
          height: extracted.height,  // tinggi
          data: Uint8Array.from(extracted.rgba),  // data piksel
        })
        // Gabungkan hasil
        for (const s of fromPure) results.add(s)
      }
      // Kembalikan semua teks unik
      return [...results]
    } catch {  // galat apa pun
      // Tidak ada hasil
      return []
    } finally {  // selalu tutup browser
      if (browser) {  // ada browser terbuka
        try {  // coba tutup
          // Tutup
          await browser.close()
        } catch {}  // kegagalan menutup diabaikan
      }
    }
  }, [])  // nilai cadangan bila antrean browser penuh
}

// Hasil akhir: rawTexts (isi mentah semua QR), urls (URL publik yang lolos penyaringan), rejectedUrls (URL atau skema yang ditolak), method (cara baca: 'png_native' = dekoder PNG di Node, 'chromium_canvas' = lewat Chromium, 'none' = tidak ada hasil).
export interface QrDecodeResult {
  rawTexts: string[]  // teks mentah dari kode QR
  urls: string[]  // tautan http(s) publik
  rejectedUrls: string[]  // tautan yang ditolak (alamat internal atau skema berbahaya)
  method: 'png_native' | 'chromium_canvas' | 'none'  // cara baca: PNG murni, kanvas Chromium, atau tidak ada
}

// Opsi: enableBrowserFallback (false = jangan pakai Chromium) dan customNonPngDecoder (pengganti dekoder JPEG/WebP; dipakai tes agar tidak meluncurkan Chromium sungguhan).
export interface QrDecodeOptions {
  enableBrowserFallback?: boolean  // boleh memakai Chromium untuk JPEG dan WebP (bawaan ya)
  customNonPngDecoder?: (buffer: Buffer, mimeType: PosterImageMime) => Promise<string[]>  // pemindai pengganti untuk tes
}

/**
 * Menyaring teks hasil pembacaan QR menjadi URL aman.
 * Parameter: rawTexts (isi mentah QR). Nilai kembali: { urls (URL http/https publik), rejectedUrls (ditolak) }, keduanya tanpa duplikat.
 * Langkah: untuk tiap teks, ambil URL di dalamnya; bila tidak ada URL tetapi teks diawali skema (regex /^[a-z][a-z0-9+.-]*:/i, mis. "javascript:..."), seluruh teks dicatat sebagai ditolak;
 * tiap URL yang ditemukan lolos hanya bila isPublicHttpUrl bernilai true (alamat internal seperti localhost atau jaringan privat ditolak). Set `seen` mencegah URL sama dicatat dua kali.
 */
export function extractQrUrlsFromStrings(rawTexts: readonly string[]): { urls: string[]; rejectedUrls: string[] } {
  // Tautan diterima
  const urls: string[] = []
  // Tautan ditolak
  const rejectedUrls: string[] = []
  // Hindari duplikat
  const seen = new Set<string>()

  // Telusuri tiap teks
  for (const raw of rawTexts) {
    // Buang spasi
    const trimmed = raw.trim()
    if (!trimmed) continue  // teks kosong dilewati
    // Ambil tautan dari teks
    const candidates = extractUrlsFromText(trimmed)
    // Tangani juga skema non-http (seperti javascript:) yang sengaja dimasukkan ke QR agar tercatat sebagai rejected.
    if (candidates.length === 0 && /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {  // tanpa tautan tetapi berskema lain (misal javascript:)
      if (!seen.has(trimmed)) {  // belum tercatat
        // Catat
        seen.add(trimmed)
        // Tolak
        rejectedUrls.push(trimmed)
      }
      // Lanjut
      continue
    }
    // Telusuri tiap tautan
    for (const url of candidates) {
      if (seen.has(url)) continue  // sudah ada: lewati
      // Catat
      seen.add(url)
      if (isPublicHttpUrl(url)) urls.push(url)  // tautan publik: diterima
      else rejectedUrls.push(url)  // bukan tautan publik: ditolak
    }
  }
  // Kembalikan hasil
  return { urls, rejectedUrls }
}

/**
 * Dekode seluruh kode QR di dalam gambar poster (PNG murni tanpa browser; JPEG/WebP lewat kanvas bila aktif).
 * Mengembalikan hanya URL http(s) publik yang lolos `isPublicHttpUrl`; URL internal/berbahaya masuk `rejectedUrls`.
 */
export async function decodeQrUrlsFromImage(
  buffer: Buffer,  // isi gambar
  mimeType: PosterImageMime,  // jenis gambar
  opts: QrDecodeOptions = {},  // opsi pemindai
): Promise<QrDecodeResult> {  // hasil pemindaian
  // Cabang: PNG -> dekoder native (tanpa browser). Bukan PNG: pakai customNonPngDecoder bila diberikan (tes; method tetap diberi label 'chromium_canvas'), lalu kembalikan kosong bila
  // enableBrowserFallback false, selain itu lewat Chromium. Method hasil Chromium menjadi 'none' bila tidak ada teks sama sekali.
  if (mimeType === 'image/png') {
    // Dekode PNG ke RGBA
    const rgba = decodePngRgba(buffer)
    if (!rgba) return { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }  // gagal dekode: tidak ada hasil
    // Pindai kode QR di piksel
    const rawTexts = decodeQrStringsFromRgba(rgba)
    // Saring tautan
    const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
    // Hasil dari PNG
    return { rawTexts, urls, rejectedUrls, method: 'png_native' }
  }

  if (opts.customNonPngDecoder) {  // ada pemindai pengganti (untuk tes)
    // Pakai pemindai itu
    const rawTexts = await opts.customNonPngDecoder(buffer, mimeType)
    // Saring tautan
    const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
    // Kembalikan hasil
    return { rawTexts, urls, rejectedUrls, method: 'chromium_canvas' }
  }

  if (opts.enableBrowserFallback === false) {  // browser dimatikan lewat opsi
    // Tidak ada hasil
    return { rawTexts: [], urls: [], rejectedUrls: [], method: 'none' }
  }

  // Jalankan Chromium untuk JPEG atau WebP
  const rawTexts = await decodeNonPngViaChromium(buffer, mimeType)
  // Saring tautan
  const { urls, rejectedUrls } = extractQrUrlsFromStrings(rawTexts)
  // Kembalikan hasil beserta cara bacanya
  return { rawTexts, urls, rejectedUrls, method: rawTexts.length > 0 ? 'chromium_canvas' : 'none' }
}
