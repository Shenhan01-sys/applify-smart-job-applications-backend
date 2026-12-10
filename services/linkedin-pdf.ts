/**
 * ============================================================================
 * services/linkedin-pdf.ts  -  Validasi unggahan PDF dan pengambilan teksnya (tahap 1 impor profil dari PDF)
 * ============================================================================
 *
 * PERAN FILE
 *   Tahap PERTAMA impor profil: dari byte PDF mentah menjadi "teks per halaman" yang rapi. Isinya:
 *     1. Pemeriksaan berkas (bukan kosong, <= 5 MB, diawali penanda "%PDF").
 *     2. Penguraian PDF di worker thread (services/pdf-parse-worker.mjs) dengan batas waktu 20 detik dan batas
 *        25 halaman.
 *     3. Penyusunan ulang teks dari koordinat (x, y) tiap potongan teks, termasuk membaca CV dua kolom
 *        (kolom kiri utuh dulu, baru kolom kanan).
 *     4. Pembersihan header/footer berulang (nomor halaman dsb.).
 *     5. Deteksi PDF tanpa teks (hasil pindai/gambar) atau teks rusak (font berkode aneh), yang nanti
 *        diteruskan ke OCR oleh linkedin-import.service.ts.
 *   Semuanya di memori. Berkas tidak ditulis ke disk, Storage, ataupun database.
 *
 * POSISI DI ALUR APPLIFY
 *   Rute POST /api/profile/import/linkedin-pdf (api/routes/profile-import.ts) memakai file ini secara langsung:
 *     - `assertPdfUpload(request.body)`  : memeriksa berkas SEBELUM batas laju dan sebelum AI dipanggil;
 *     - `PDF_MAX_BYTES`                  : batas badan permintaan (BODY_LIMIT = PDF_MAX_BYTES + 1);
 *     - `LinkedInImportError`            : galat bertipe yang diterjemahkan rute menjadi status HTTP + kode.
 *   Lalu services/linkedin-import.service.ts (`importFromPdf`) memakai `extractPdfPages`, `findSparsePages`,
 *   `isGarbledPdfText`, `meaningfulChars`, dan konstanta pesan. Hasil teks diteruskan ke
 *   services/linkedin-import.ts (parser/normalisasi) dan, bila perlu, ke services/pdf-ocr.ts (OCR Gemini).
 *   File ini memanggil: pustaka `unpdf` (langsung, hanya jalur cadangan) dan services/pdf-parse-worker.mjs (utama).
 *
 * ANALOGI LARAVEL/MySQL
 *   `assertPdfUpload` mirip aturan validasi `file|mimes:pdf|max:5120` di Laravel Form Request. Worker thread mirip
 *   Job queue terpisah agar request web tidak tertahan oleh pekerjaan berat.
 *
 * DAFTAR ISI
 *   - Konstanta batas & pesan : PDF_MAX_BYTES, PDF_MAX_PAGES, PDF_MIN_TEXT_CHARS, PDF_MIN_PAGE_CHARS,
 *                               OCR_NOT_CONFIGURED_MESSAGE, OCR_UNAVAILABLE_MESSAGE, PDF_NO_TEXT_MESSAGE, PDF_PARSE_TIMEOUT_MS
 *   - ImportErrorCode, LinkedInImportError : galat impor bertipe (status HTTP + kode + pesan Indonesia).
 *   - assertPdfUpload()                    : validasi berkas.
 *   - isGarbledPdfText(), meaningfulChars(), findSparsePages() : deteksi teks rusak / halaman tipis.
 *   - PdfTextItem, joinLineItems(), itemsToLines(), reconstructPageTextFromItems() : menyusun teks dari koordinat.
 *   - stripRepeatedHeadersFooters()        : membuang header/footer berulang.
 *   - withTimeout(), resolveWorkerScriptUrl(), parsePdfInWorker() : menjalankan worker thread dengan timeout.
 *   - finalizePages(), extractPdfPages(), readPages() : penyelesaian dan pintu masuk utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa PDF diurai di worker thread dan bukan di fungsi biasa dengan timeout?
 *   J: Timeout berbasis Promise tidak bisa menghentikan pekerjaan CPU yang sedang berjalan. Dengan worker thread,
 *      `worker.terminate()` memutus pekerjaan itu secara nyata (lihat komentar di pdf-parse-worker.mjs).
 *   T: Bagaimana CV dua kolom dibaca dengan benar?
 *   J: reconstructPageTextFromItems mencari "celah vertikal" (gutter) di tengah halaman. Bila ditemukan, kolom kiri
 *      dibaca dari atas ke bawah dulu, baru kolom kanan; bila tidak, seluruh halaman dibaca baris demi baris.
 *   T: Kenapa ada dua ambang karakter (PDF_MIN_TEXT_CHARS = 80 dan PDF_MIN_PAGE_CHARS = 20)?
 *   J: 80 menilai SELURUH berkas (kurang dari itu dianggap pindaian). 20 menilai SATU halaman pada PDF hibrida,
 *      supaya hanya halaman bergambar yang di-OCR sementara halaman bertulisan dipakai apa adanya.
 */

// Modul bawaan Node.js. `existsSync` = cek sinkron apakah sebuah file ada (dipakai mencari skrip worker).
import { existsSync } from 'node:fs'
// `Worker` = kelas untuk menjalankan file JavaScript di thread terpisah (worker_threads).
import { Worker } from 'node:worker_threads'
// `unpdf` = pustaka pembungkus pdf.js untuk server. Di file ini hanya dipakai di jalur cadangan `readPages`
// (bila skrip worker tidak ditemukan): getDocumentProxy membuka PDF, extractTextItems mengambil potongan teks
// berkoordinat, extractText mengambil teks polos per halaman.
import { extractText, extractTextItems, getDocumentProxy } from 'unpdf'

/**
 * Validasi dan ekstraksi teks PDF untuk impor profil dari PDF LinkedIn. Semuanya di memori: berkas tidak ditulis
 * ke disk, Storage, maupun database. Isi teks tidak pernah dicatat di log; hanya ukuran dan jumlah halaman.
 */

// Hitungan: 5 x 1024 x 1024 = 5.242.880 byte (5 MB). Dipakai route sebagai batas badan permintaan (BODY_LIMIT) dan di
// assertPdfUpload. Ada tes lintas-repo (tests/gel7-cross-repo-contracts.test.ts) yang memastikan angka 5 MB sama
// di backend, worker, dan frontend; jadi bila diubah, ubah juga di sana.
/** Batas ukuran sama dengan unggah CV (5 MB). */
export const PDF_MAX_BYTES = 5 * 1024 * 1024
// Batas halaman: diteruskan ke worker sebagai `maxPages`. Worker memeriksa jumlah halaman SEBELUM mengambil teks,
// sehingga PDF ratusan halaman ditolak cepat (422 pdf_too_long) tanpa memakan CPU.
/** PDF profil LinkedIn paling panjang yang masih wajar. Lebih dari ini ditolak sebelum diurai. */
export const PDF_MAX_PAGES = 25
// Ambang untuk SELURUH berkas: jumlah karakter bukan-spasi di semua halaman. Kurang dari 80 = dianggap pindaian/gambar,
// lalu service memanggil OCR. Kalau dinaikkan, PDF bertulisan sedikit (mis. CV satu halaman pendek) lebih sering
// salah dianggap gambar; kalau diturunkan, PDF pindai dengan sedikit "noise" teks bisa lolos tanpa OCR.
/** Di bawah ini (tanpa spasi) PDF dianggap hasil pindai atau gambar: tidak ada teks yang bisa dibaca. */
export const PDF_MIN_TEXT_CHARS = 80
/**
 * PDF hibrida: halaman dengan huruf dan angka kurang dari ini dianggap tanpa lapisan teks (gambar atau kosong).
 * Hanya dipakai bila halaman lain di berkas yang sama punya teks; PDF yang seluruhnya tipis tetap lewat PDF_MIN_TEXT_CHARS.
 */
export const PDF_MIN_PAGE_CHARS = 20
// Tiga pesan di bawah ditulis dalam Bahasa Indonesia karena langsung ditampilkan ke pengguna di frontend.
//   OCR_NOT_CONFIGURED_MESSAGE : PDF berupa gambar, tetapi server tidak punya kunci OCR (GEMINI_API_KEY kosong).
//   OCR_UNAVAILABLE_MESSAGE    : kunci ada, tetapi layanan OCR gagal/habis kuota/timeout saat ini.
//   PDF_NO_TEXT_MESSAGE        : PDF tidak punya teks yang bisa dibaca (dipakai juga saat OCR tidak menemukan teks).
// Ketiganya dikaitkan dengan kode galat 'ocr_unavailable' dan 'pdf_no_text' di bawah.
export const OCR_NOT_CONFIGURED_MESSAGE =
  'PDF ini berupa gambar, tetapi layanan pembaca teks gambar (OCR) belum diaktifkan di server ini. Unduh ulang CV dari Canva sebagai PDF Standar tanpa opsi Ratakan PDF, atau isi profil secara manual.'
export const OCR_UNAVAILABLE_MESSAGE =
  'PDF ini berupa gambar, dan pembaca teks gambar (OCR) sedang tidak tersedia. Coba lagi beberapa menit lagi. Bila tetap gagal, unduh ulang CV dari Canva sebagai PDF Standar tanpa opsi Ratakan PDF.'
export const PDF_NO_TEXT_MESSAGE =
  'Teks di PDF ini tidak bisa dibaca karena isinya berupa gambar (hasil pindai, atau CV Canva yang diunduh dengan opsi Ratakan PDF). Unduh ulang dari Canva sebagai PDF Standar tanpa Ratakan PDF, atau dari LinkedIn: Lainnya, Simpan ke PDF.'
// Batas waktu penguraian PDF di worker: 20 detik (20_000 ms; garis bawah pada angka hanya pemisah ribuan agar
// mudah dibaca, nilainya tetap 20000). Lewat dari itu worker di-terminate dan galat
// 'pdf_parse_timeout' dilempar (akhirnya menjadi 422 pdf_unreadable di extractPdfPages).
const PDF_PARSE_TIMEOUT_MS = 20_000

// Union type string literal = daftar nilai yang BOLEH dipakai sebagai kode galat; TypeScript akan menolak kode
// di luar daftar saat kompilasi. Kode-kode ini juga dibaca frontend untuk menampilkan pesan yang sesuai.
// Peta ke status HTTP (lihat pemakai di api/routes/profile-import.ts dan pemanggil `new LinkedInImportError`):
//   not_pdf 400/415 | empty_file 400 | file_too_large 413 | pdf_unreadable 422 | pdf_too_long 422
//   pdf_no_text 422 | nothing_found 422 | ocr_unavailable 503
export type ImportErrorCode =
  | 'not_pdf'
  | 'empty_file'
  | 'file_too_large'
  | 'pdf_unreadable'
  | 'pdf_too_long'
  | 'pdf_no_text'
  | 'ocr_unavailable'
  | 'nothing_found'

/*
 * Penjelasan tambahan untuk LinkedInImportError (JSDoc asli tepat di bawah).
 * Kelas ini turunan `Error` bawaan JavaScript. Parameter konstruktor memakai "parameter property" TypeScript:
 * `readonly statusCode: ...` di daftar parameter otomatis membuat DAN mengisi properti `this.statusCode`
 * (hemat menulis `this.statusCode = statusCode`). Tipe `400 | 413 | 415 | 422 | 503` = hanya 5 angka itu yang
 * diizinkan sebagai status HTTP. `code` memakai ImportErrorCode di atas. `message` diteruskan ke `super(message)`.
 * `this.name` diset agar `error.name` bisa dikenali di log (log hanya mencatat nama galat, bukan pesannya).
 * Rute memakai `error instanceof LinkedInImportError` untuk memilih balasan JSON { success:false, code, error }.
 * Kalau diubah: menghapus `this.name = ...` membuat nama galat jadi "Error" biasa sehingga log kurang jelas;
 *   menambah angka status baru harus disertai penanganannya di rute.
 */
/** Galat impor dengan status HTTP dan kode yang dibaca antarmuka. `message` siap tampil (Bahasa Indonesia). */
export class LinkedInImportError extends Error {
  constructor(
    readonly statusCode: 400 | 413 | 415 | 422 | 503,
    readonly code: ImportErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'LinkedInImportError'
  }
}

/*
 * Penjelasan tambahan untuk assertPdfUpload (JSDoc asli tepat di bawah).
 *
 * Parameter: body - `request.body` mentah dari Fastify (tipe unknown karena belum dicek). Rute memasang parser
 *   konten yang mengubah badan `application/pdf` menjadi Buffer (parseAs: 'buffer').
 * Nilai kembali: Buffer yang sama bila lolos. Tidak lolos -> melempar LinkedInImportError (tidak mengembalikan apa-apa).
 * Urutan pemeriksaan (berhenti di yang pertama gagal):
 *   1. Bukan Buffer                          -> 400 not_pdf
 *   2. Panjang 0                             -> 400 empty_file
 *   3. Panjang > PDF_MAX_BYTES (5 MB)        -> 413 file_too_large
 *   4. 4 byte pertama bukan "%PDF"           -> 400 not_pdf   (tanda tangan/"magic number" berkas PDF)
 * `subarray(0, 4)` mengambil 4 byte pertama tanpa menyalin; `toString('latin1')` mengubahnya jadi teks 1 byte
 * per karakter sehingga bisa dibandingkan dengan '%PDF'.
 * Efek samping: tidak ada. Dipanggil route SEBELUM batas laju, jadi berkas salah tidak menghabiskan jatah impor.
 * Kalau diubah: bila cek "%PDF" dihapus, berkas apa pun (mis. gambar atau .exe) diteruskan ke pembaca PDF dan baru
 *   gagal belakangan sebagai 422 pdf_unreadable (lebih lambat dan pesannya kurang jelas).
 *   Catatan: pemeriksaan ini hanya melihat awal berkas, bukan membuktikan PDF itu utuh.
 */
/** Berkas harus berupa PDF sungguhan: tidak kosong, di bawah batas ukuran, dan diawali penanda `%PDF`. */
export function assertPdfUpload(body: unknown): Buffer {
  if (!Buffer.isBuffer(body)) {
    throw new LinkedInImportError(400, 'not_pdf', 'Unggah berkas PDF (CV standar atau simpan dari LinkedIn).')
  }
  if (body.length === 0) {
    throw new LinkedInImportError(400, 'empty_file', 'Berkas kosong. Pilih berkas PDF yang valid.')
  }
  if (body.length > PDF_MAX_BYTES) {
    throw new LinkedInImportError(413, 'file_too_large', 'Ukuran PDF terlalu besar, maksimal 5 MB. Kompres PDF atau ekspor ulang dengan ukuran lebih kecil.')
  }
  if (body.subarray(0, 4).toString('latin1') !== '%PDF') {
    throw new LinkedInImportError(400, 'not_pdf', 'Berkas ini bukan PDF. Unggah berkas PDF yang valid.')
  }
  return body
}

/*
 * Penjelasan tambahan untuk isGarbledPdfText (JSDoc asli tepat di bawah).
 *
 * Latar belakang: sebagian PDF (font CID dengan tabel ToUnicode rusak) menghasilkan teks "sampah" dengan jumlah
 * karakter normal, sehingga lolos ambang PDF_MIN_TEXT_CHARS padahal tidak terbaca. Fungsi ini mendeteksinya
 * supaya alur otomatis pindah ke OCR.
 * Parameter: pages - teks per halaman (readonly = tidak akan diubah fungsi ini).
 * Nilai kembali: true bila teks dianggap sampah. Murni, tanpa efek samping.
 * Langkah (kondisi true pertama yang terpenuhi menang):
 *   0. Hitung `nonWs` = seluruh teks tanpa spasi. Bila kurang dari 80 karakter -> false (itu urusan "terlalu pendek").
 *   1. Karakter "buruk" >= 15% dari nonWs -> true. Karakter buruk = U+FFFD (karakter pengganti), area privat
 *      Unicode U+E000 sampai U+F8FF, dan karakter kontrol selain tab/baris baru.
 *   2. Huruf+angka kurang dari 35% dari nonWs -> true (didominasi simbol).
 *   3. nonWs >= 120 karakter tetapi kata sah (3 huruf berurutan atau lebih) kurang dari 5 -> true.
 *   Selain itu false.
 * Kalau diubah: menaikkan 0.15 / 0.35 membuat lebih banyak PDF dianggap sampah (lebih banyak OCR, biaya lebih
 *   tinggi); menurunkannya membuat sampah lolos ke parser dan hasilnya berantakan.
 */
/**
 * Deteksi teks sampah hasil CIDFont / tabel ToUnicode rusak (48.1 BS-U1-03):
 * panjang non-spasi bisa >= 80 karakter tetapi isinya didominasi karakter pengganti (\uFFFD), area privat Unicode,
 * atau simbol acak tanpa kata terbaca. Mengembalikan true agar layanan otomatis jatuh ke OCR.
 */
export function isGarbledPdfText(pages: readonly string[]): boolean {
  const joined = pages.join('\n')
  // \s+ = satu atau lebih spasi/tab/baris baru; diganti '' (dihapus) supaya yang tersisa hanya karakter tampak.
  const nonWs = joined.replace(/\s+/g, '')
  if (nonWs.length < PDF_MIN_TEXT_CHARS) return false
  // Regex karakter buruk, dalam kurung siku (salah satu dari):
  //   \uFFFD            karakter pengganti (tanda "?" berlian) yang muncul saat pembacaan gagal
  //   \uE000-\uF8FF     area penggunaan pribadi Unicode (glyph ikon/font tanpa makna teks)
  //   \u0000-\u0008, \u000B, \u000C, \u000E-\u001F   karakter kontrol ASCII selain tab (\u0009), LF (\u000A), CR (\u000D)
  // Flag g = cari semua; `match` mengembalikan larik semua kecocokan (atau null, makanya `?? []`).
  const badGlyphs = (nonWs.match(/[\uFFFD\uE000-\uF8FF\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) ?? []).length
  if (badGlyphs / nonWs.length >= 0.15) return true
  const alnum = meaningfulChars(nonWs)
  if (alnum / nonWs.length < 0.35) return true
  // \p{L}{3,} = tiga huruf (huruf apa pun di semua bahasa, properti Unicode "Letter") atau lebih berturut-turut = "kata".
  // Flag u wajib untuk \p{...}.
  const words = joined.match(/\p{L}{3,}/gu) ?? []
  if (nonWs.length >= 120 && words.length < 5) return true
  return false
}

/*
 * Penjelasan tambahan untuk meaningfulChars: pola [\p{L}\p{N}] = satu huruf (\p{L}) atau satu angka (\p{N}) dari
 * bahasa apa pun; flag g (semua) dan u (Unicode). Hasil `match` null bila tak ada -> `?? []` menjadikannya 0.
 * Dipakai untuk menilai "seberapa banyak isi nyata" sebuah halaman, mengabaikan spasi, tanda baca, dan simbol.
 */
/** Jumlah huruf dan angka (tanpa spasi dan tanda baca) dalam teks satu halaman. */
export function meaningfulChars(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length
}

/*
 * Penjelasan tambahan untuk findSparsePages (JSDoc asli tepat di bawah).
 * Contoh: PDF 3 halaman; hal. 1 dan 3 punya teks, hal. 2 berupa gambar -> hasil [2]. PDF 3 halaman yang SEMUA
 * tipis -> [] (karena itu urusan PDF_MIN_TEXT_CHARS untuk seluruh berkas, bukan OCR sebagian). Semua cukup -> [].
 * Parameter: pages - teks per halaman. Nilai kembali: nomor halaman yang akan di-OCR (mulai dari 1, bukan 0).
 * Kondisi `sparse.length < pages.length` adalah kunci "hibrida": ada paling sedikit satu halaman yang tebal.
 * Kalau diubah: bila syarat itu dihapus, PDF pindaian penuh akan masuk jalur OCR sebagian (bukan OCR penuh).
 */
/**
 * Nomor halaman (mulai 1) yang lapisan teksnya kosong atau terlalu pendek, tetapi hanya untuk PDF hibrida: ada
 * halaman yang punya teks dan ada yang tidak. Bila semua halaman tipis atau semua halaman cukup, hasilnya
 * kosong (perilaku lama: OCR hanya lewat PDF_MIN_TEXT_CHARS untuk seluruh berkas).
 */
export function findSparsePages(pages: string[]): number[] {
  const sparse: number[] = []
  pages.forEach((p, i) => {
    // i dimulai dari 0, nomor halaman manusia dimulai dari 1, makanya `i + 1`.
    if (meaningfulChars(p) < PDF_MIN_PAGE_CHARS) sparse.push(i + 1)
  })
  return sparse.length > 0 && sparse.length < pages.length ? sparse : []
}

// Satu potongan teks dari pdf.js (`extractTextItems`). Koordinat memakai sistem PDF: x ke kanan, y ke ATAS
// (y besar = dekat bagian atas halaman). Satuannya "point" PDF (1/72 inci).
//   str    : isi teks potongan (bisa satu kata, satu baris, atau sepotong kata)
//   x, y   : posisi titik awal teks
//   width  : lebar potongan (opsional), height : tinggi (opsional, tidak dipakai di file ini)
//   hasEOL : penanda pustaka bahwa potongan ini mengakhiri baris (opsional, tidak dipakai di file ini)
export interface PdfTextItem {
  str: string
  x: number
  y: number
  width?: number
  height?: number
  hasEOL?: boolean
}

// Dua potongan dianggap SEBARIS bila selisih y-nya <= 3 point. Menaikkan nilai ini menggabungkan baris yang
// berdekatan (mis. subskrip); menurunkannya bisa memecah satu baris menjadi dua.
const LINE_Y_TOLERANCE = 3
// Lebar celah kosong minimum (18 point, kira-kira 6 mm) di antara dua kolom agar dianggap dua kolom sungguhan.
const GUTTER_MIN_WIDTH = 18

/*
 * Penjelasan tambahan untuk joinLineItems (fungsi privat).
 * Tujuan: menggabungkan potongan-potongan satu baris menjadi satu string, menyisipkan spasi di tempat yang tepat.
 * Parameter: items - potongan yang sudah diketahui sebaris. Nilai kembali: teks satu baris yang sudah dirapikan.
 * Langkah: (1) urutkan dari kiri ke kanan (x naik). (2) untuk tiap potongan, bila jarak dari akhir potongan
 *   sebelumnya (`prevEnd`) lebih dari 1,5 point dan belum ada spasi di antaranya, sisipkan satu spasi
 *   (pdf.js sering memecah teks tanpa spasi, jadi spasi harus ditebak dari jarak). (3) hitung `prevEnd` dari
 *   x + lebar; bila lebar tidak tersedia/tak sah, perkirakan 4 point per karakter. (4) akhirnya ratakan
 *   spasi/tab berurutan menjadi satu dan trim.
 * Kalau diubah: ambang 1,5 point menentukan kapan dua potongan dianggap kata terpisah. Terlalu kecil -> kata
 *   terpecah oleh spasi liar; terlalu besar -> kata menempel ("JohnDoe").
 */
function joinLineItems(items: readonly PdfTextItem[]): string {
  // `[...items]` menyalin larik dulu supaya sort() (yang mengubah larik asli) tidak merusak masukan.
  const sorted = [...items].sort((a, b) => a.x - b.x)
  let line = ''
  let prevEnd: number | null = null
  for (const item of sorted) {
    const text = String(item.str ?? '')
    if (!text) continue
    if (prevEnd !== null && item.x - prevEnd > 1.5 && !line.endsWith(' ') && !text.startsWith(' ')) {
      line += ' '
    }
    line += text
    const w = typeof item.width === 'number' && Number.isFinite(item.width) && item.width >= 0 ? item.width : text.length * 4
    prevEnd = item.x + w
  }
  // Regex [ \t]+ = satu atau lebih spasi/tab -> diganti satu spasi.
  return line.replace(/[ \t]+/g, ' ').trim()
}

/*
 * Penjelasan tambahan untuk itemsToLines (fungsi privat).
 * Tujuan: mengelompokkan potongan teks menjadi baris-baris, urut dari ATAS ke BAWAH halaman.
 * Parameter: items - potongan acak urutannya. Nilai kembali: larik string, satu per baris (baris kosong dibuang).
 * Langkah: (1) saring potongan yang `str`-nya string tak kosong dan koordinatnya angka berhingga.
 *   (2) urutkan: bila beda y lebih dari toleransi, y lebih besar (lebih atas) dulu; bila sebaris, x kecil dulu.
 *   (3) kelompokkan: potongan masuk ke baris terakhir bila selisih y-nya dengan potongan PERTAMA baris itu
 *   <= toleransi, kalau tidak buka baris baru. (4) tiap kelompok digabung oleh joinLineItems.
 * Catatan: comparator dengan toleransi bukan urutan "sempurna" secara matematis, tetapi cukup untuk dokumen nyata.
 */
function itemsToLines(items: readonly PdfTextItem[]): string[] {
  // `it?.str` = optional chaining, aman bila elemen null/undefined. Number.isFinite menolak NaN dan Infinity.
  const valid = items.filter((it) => typeof it?.str === 'string' && it.str.trim().length > 0 && Number.isFinite(it.x) && Number.isFinite(it.y))
  if (valid.length === 0) return []
  const sorted = [...valid].sort((a, b) => (Math.abs(b.y - a.y) > LINE_Y_TOLERANCE ? b.y - a.y : a.x - b.x))
  // lines = larik baris; setiap baris = larik potongan.
  const lines: PdfTextItem[][] = []
  for (const item of sorted) {
    const last = lines[lines.length - 1]
    if (!last || Math.abs(last[0].y - item.y) > LINE_Y_TOLERANCE) {
      lines.push([item])
    } else {
      last.push(item)
    }
  }
  // filter(Boolean) membuang string kosong.
  return lines.map(joinLineItems).filter(Boolean)
}

/*
 * Penjelasan tambahan untuk reconstructPageTextFromItems (JSDoc asli tepat di bawah). Ini fungsi paling rumit
 * di file ini; ringkasnya: "tebak apakah halaman ini dua kolom; kalau ya, baca kolom kiri dulu baru kanan".
 *
 * Parameter: items - potongan teks SATU halaman (urutan bebas). Nilai kembali: teks halaman, baris dipisah "\n".
 * Efek samping: tidak ada (murni; hanya membuat larik baru).
 * Langkah kerja:
 *   1. Saring potongan sah (teks tak kosong, x dan y berhingga). Kosong -> ''.
 *   2. Hitung minX dan maxX (batas kiri dan kanan seluruh teks) lalu `span` = lebarnya. Halaman SEMPIT
 *      (span < 120 point) atau SEDIKIT teks (< 6 potongan) selalu dianggap satu kolom -> itemsToLines.
 *   3. Kumpulkan "kandidat awal kolom kanan": nilai x unik dari potongan yang cukup sempit (lebar < 55% span;
 *      potongan selebar halaman tidak mungkin awal kolom). Hanya yang berada di 25%..75% lebar halaman dicoba.
 *   4. Untuk tiap kandidat: tarik garis tegak `probeX` (= kandidat - 2). Syarat agar dianggap kolom sungguhan:
 *        - sisi kiri (potongan yang berakhir sebelum garis) dan sisi kanan masing-masing >= 2 potongan;
 *        - kedua sisi tumpang tindih secara vertikal (ada rentang y yang sama);
 *        - dalam area badan (di bawah/di sebelah area tumpang tindih), potongan yang MELINTASI garis tidak lebih
 *          dari 10% (kalau banyak yang melintasi, itu teks selebar halaman, bukan dua kolom);
 *        - masing-masing kolom punya >= 2 baris;
 *        - celah (gutter) antara ujung kanan teks kolom kiri dan awal kolom kanan >= GUTTER_MIN_WIDTH (18 point).
 *      Skor = (jumlah baris kolom yang lebih pendek x 100) + lebar celah; kandidat berskor tertinggi menang, dan
 *      `splitX` = titik tengah celah.
 *   5. Tidak ada kandidat lolos -> satu kolom. Ada -> pisahkan: potongan lebar yang melintasi splitX dan berada
 *      DI ATAS area dua kolom dianggap header (mis. nama di bagian atas CV), lalu urutan keluaran:
 *      header, kolom kiri (atas ke bawah), kolom kanan (atas ke bawah).
 * Kalau diubah: GUTTER_MIN_WIDTH lebih kecil -> tabel/teks berspasi lebar bisa salah dikira dua kolom;
 *   lebih besar -> CV dua kolom dengan celah sempit dibaca bercampur (baris kiri dan kanan berselang-seling).
 *   Mengubah bobot `* 100` mengubah apakah kandidat yang seimbang jumlah barisnya atau yang celahnya lebar menang.
 */
/**
 * Rekonstruksi teks satu halaman dari koordinat (x, y) `extractTextItems` (audit 47.1 P2-3).
 * Jika halaman memiliki tata letak 2 kolom yang terpisah jelas (mis. CV Word/PPT dua kolom),
 * kolom kiri dibaca utuh dari atas ke bawah baru diikuti kolom kanan, alih-alih bercampur antar-kolom.
 */
export function reconstructPageTextFromItems(items: readonly PdfTextItem[]): string {
  const valid = items.filter((it) => typeof it?.str === 'string' && it.str.trim().length > 0 && Number.isFinite(it.x) && Number.isFinite(it.y))
  if (valid.length === 0) return ''

  // minX/maxX dimulai dari +Infinity/-Infinity supaya potongan pertama otomatis mengganti nilainya.
  let minX = Infinity
  let maxX = -Infinity
  for (const it of valid) {
    const w = typeof it.width === 'number' && Number.isFinite(it.width) && it.width > 0 ? it.width : 0
    if (it.x < minX) minX = it.x
    if (it.x + w > maxX) maxX = it.x + w
  }
  const span = maxX - minX
  // Terlalu sempit atau terlalu sedikit teks untuk dua kolom: baca apa adanya.
  if (span < 120 || valid.length < 6) {
    return itemsToLines(valid).join('\n')
  }

  // Cari celah vertikal (gutter) pada kandidat x di rentang tengah halaman (25%..75%).
  // itemWidth: lebar potongan; bila tak tersedia, perkirakan 4 point per karakter.
  const itemWidth = (it: PdfTextItem) => (typeof it.width === 'number' && Number.isFinite(it.width) && it.width > 0 ? it.width : String(it.str).length * 4)
  const narrow = valid.filter((it) => itemWidth(it) < span * 0.55)
  // `new Set(...)` membuang nilai x yang sama, `[...set]` mengubah kembali jadi larik, lalu diurutkan naik.
  const leftStarts = [...new Set(narrow.map((it) => it.x))].sort((a, b) => a - b)
  const lowBound = minX + span * 0.25
  const highBound = minX + span * 0.75

  let splitX: number | null = null
  let bestScore = -1
  for (const candX of leftStarts) {
    // Kandidat di luar 25%..75% lebar halaman tidak mungkin pembatas dua kolom.
    if (candX < lowBound || candX > highBound) continue
    // Garis uji digeser 2 point ke kiri supaya potongan yang tepat dimulai di candX masuk sisi kanan.
    const probeX = candX - 2
    // Cari bagian badan di mana kolom kiri dan kanan tidak melintasi probeX.
    const leftSide = valid.filter((it) => it.x + itemWidth(it) <= probeX)
    const rightSide = valid.filter((it) => it.x >= probeX)
    if (leftSide.length < 2 || rightSide.length < 2) continue
    // Math.max(...larik) = nilai terbesar di larik (spread mengurai elemen larik jadi argumen).
    const leftMaxY = Math.max(...leftSide.map((it) => it.y))
    const leftMinY = Math.min(...leftSide.map((it) => it.y))
    const rightMaxY = Math.max(...rightSide.map((it) => it.y))
    const rightMinY = Math.min(...rightSide.map((it) => it.y))
    // Rentang y yang dimiliki KEDUA sisi: dari overlapBottom sampai overlapTop. Bila kosong, sisi-sisi itu tidak
    // berdampingan (mis. satu di atas, satu di bawah) -> bukan kolom.
    const overlapTop = Math.min(leftMaxY, rightMaxY)
    const overlapBottom = Math.max(leftMinY, rightMinY)
    if (overlapTop <= overlapBottom) continue

    // body = potongan pada atau di bawah puncak area dua kolom (y lebih kecil = lebih ke bawah halaman).
    const body = valid.filter((it) => it.y <= overlapTop + LINE_Y_TOLERANCE)
    // crossing = potongan yang mulai di kiri garis tetapi berakhir lebih dari 4 point di kanan garis.
    const crossing = body.filter((it) => it.x < probeX && it.x + itemWidth(it) > probeX + 4)
    if (crossing.length > Math.floor(body.length * 0.1)) continue

    const leftRows = itemsToLines(body.filter((it) => it.x < probeX)).length
    const rightRows = itemsToLines(body.filter((it) => it.x >= probeX)).length
    if (leftRows < 2 || rightRows < 2) continue

    const maxLeftEnd = Math.max(...body.filter((it) => it.x < probeX).map((it) => it.x + itemWidth(it)))
    const minRightStart = Math.min(...body.filter((it) => it.x >= probeX).map((it) => it.x))
    const gutter = minRightStart - maxLeftEnd
    if (gutter < GUTTER_MIN_WIDTH) continue

    // Skor: utamakan jumlah baris (kolom seimbang dan berisi) lalu lebar celah sebagai pemutus seri.
    const score = Math.min(leftRows, rightRows) * 100 + gutter
    if (score > bestScore) {
      bestScore = score
      // Garis pemisah ditaruh di tengah celah.
      splitX = (maxLeftEnd + minRightStart) / 2
    }
  }

  // Tidak ada pembatas kolom yang meyakinkan: baca seluruh halaman baris demi baris.
  if (splitX === null) {
    return itemsToLines(valid).join('\n')
  }

  // Tanda `!` (non-null assertion) memberi tahu TypeScript bahwa splitX pasti bukan null di sini (sudah dicek di atas).
  const colLeft = valid.filter((it) => it.x < splitX!)
  const colRight = valid.filter((it) => it.x >= splitX!)
  // bodyTop = puncak area dua kolom (y tertinggi yang dimiliki KEDUA kolom) + toleransi. Di atas ini = zona header.
  const bodyTop = Math.max(
    Math.min(Math.max(...colLeft.map((it) => it.y)), Math.max(...colRight.map((it) => it.y))) + LINE_Y_TOLERANCE,
    0
  )
  // Item lebar yang melintasi batas kolom dan berada di atas area 2 kolom tetap menjadi header atas.
  const headerItems = valid.filter((it) => it.y > bodyTop && it.x < splitX! && it.x + itemWidth(it) > splitX!)
  const headerSet = new Set(headerItems)
  const leftItems = valid.filter((it) => !headerSet.has(it) && it.x < splitX!)
  const rightItems = valid.filter((it) => !headerSet.has(it) && it.x >= splitX!)

  // Urutan baca akhir: header -> seluruh kolom kiri -> seluruh kolom kanan.
  return [
    ...itemsToLines(headerItems),
    ...itemsToLines(leftItems),
    ...itemsToLines(rightItems),
  ].join('\n')
}

// Pola judul bagian CV yang TIDAK boleh dianggap header/footer berulang. Dibaca: ^ awal, (?:a|b|...) salah satu kata
// (bahasa Inggris atau Indonesia), $ akhir, flag i = tanpa membedakan huruf besar/kecil. Jadi baris yang seluruhnya
// hanya "Experience" atau "Pendidikan" dilindungi dari penghapusan.
const SECTION_LIKE_RE = /^(?:summary|ringkasan|experience|pengalaman|education|pendidikan|skills|keahlian|projects|proyek|certifications|sertifikasi)$/i
// Pola penghitung halaman: "Page 2", "Halaman 2", "Hal. 2", boleh diikuti "of 5" / "dari 5" / "/ 5". Dibaca:
//   (?:page|halaman|hal\.?)              kata "page", "halaman", atau "hal" dengan titik opsional
//   \s*\d+                               spasi opsional lalu nomor
//   (?:\s*(?:of|dari|\/)\s*\d+)?         bagian opsional " of 5" / " dari 5" / " / 5"
const PAGE_COUNTER_RE = /^(?:page|halaman|hal\.?)\s*\d+(?:\s*(?:of|dari|\/)\s*\d+)?$/i

/*
 * Penjelasan tambahan untuk stripRepeatedHeadersFooters (JSDoc asli tepat di bawah).
 *
 * Tujuan: nomor halaman dan judul dokumen yang berulang di tiap halaman ("Hans Gunawan - Page 2 of 3") akan
 *   mengotori teks yang dikirim ke parser/AI; fungsi ini membuangnya.
 * Parameter: pages - teks per halaman. Nilai kembali: larik halaman baru (masukan tidak diubah).
 * Langkah:
 *   1. Kurang dari 3 halaman -> kembalikan salinan apa adanya (terlalu sedikit untuk menyimpulkan "berulang").
 *   2. threshold = paling sedikit 3 halaman atau 60% dari jumlah halaman (dibulatkan ke atas), mana yang lebih besar.
 *   3. Untuk tiap halaman ambil baris pertama dan baris terakhir yang tidak kosong, lalu "dinormalkan":
 *      semua angka diganti '#' dan huruf dikecilkan, sehingga "Page 1" dan "Page 2" sama-sama menjadi "page #".
 *      Hitung berapa halaman yang punya baris normal itu di posisi pertama/terakhir (firstCounts/lastCounts).
 *      Baris yang murni judul bagian (SECTION_LIKE_RE) tidak dihitung.
 *   4. Tiap halaman dirapikan: buang baris kosong di ujung, lalu hapus baris pertama bila muncul >= threshold
 *      halaman ATAU cocok pola penghitung halaman; hal yang sama untuk baris terakhir. Hanya dihapus bila halaman
 *      masih punya lebih dari 1 baris (tidak mengosongkan halaman).
 * Kalau diubah: menurunkan threshold (0.6) membuat baris yang kebetulan sama di sebagian halaman ikut terhapus
 *   (risiko menghapus isi sah); menghapus `PAGE_COUNTER_RE` membuat "Page 1 of 3" yang hanya ada di satu halaman
 *   tetap tinggal.
 */
/**
 * Hapus header/footer berulang di dokumen >= 3 halaman (mis. nomor halaman atau nama dokumen yang muncul
 * identik di baris pertama/terakhir >= 60% halaman, audit 47.1 P2-3).
 */
export function stripRepeatedHeadersFooters(pages: readonly string[]): string[] {
  if (pages.length < 3) return [...pages]
  const threshold = Math.max(3, Math.ceil(pages.length * 0.6))
  const splitPages = pages.map((p) => p.split('\n'))
  // Map<string, number> = kamus baris-ternormalisasi -> berapa halaman yang memilikinya di posisi itu.
  const firstCounts = new Map<string, number>()
  const lastCounts = new Map<string, number>()

  // \d+ = satu atau lebih angka -> diganti '#'. Contoh: "Halaman 12 dari 30" -> "halaman # dari #".
  const normEdge = (line: string): string => line.trim().replace(/\d+/g, '#').toLowerCase()

  for (const lines of splitPages) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean)
    if (nonEmpty.length === 0) continue
    const first = normEdge(nonEmpty[0])
    const last = normEdge(nonEmpty[nonEmpty.length - 1])
    // `(map.get(k) ?? 0) + 1` = tambah satu ke hitungan yang ada (atau mulai dari 0).
    if (first && !SECTION_LIKE_RE.test(nonEmpty[0])) firstCounts.set(first, (firstCounts.get(first) ?? 0) + 1)
    // Baris terakhir hanya dihitung bila halaman punya > 1 baris, supaya halaman satu baris tidak dihitung dobel.
    if (last && nonEmpty.length > 1 && !SECTION_LIKE_RE.test(nonEmpty[nonEmpty.length - 1])) {
      lastCounts.set(last, (lastCounts.get(last) ?? 0) + 1)
    }
  }

  return splitPages.map((lines) => {
    const trimmed = [...lines]
    // Buang baris kosong di awal dan akhir (shift = buang elemen pertama, pop = buang elemen terakhir).
    while (trimmed.length > 0 && !trimmed[0].trim()) trimmed.shift()
    while (trimmed.length > 0 && !trimmed[trimmed.length - 1].trim()) trimmed.pop()
    if (trimmed.length > 1) {
      const firstRaw = trimmed[0].trim()
      if ((firstCounts.get(normEdge(firstRaw)) ?? 0) >= threshold || PAGE_COUNTER_RE.test(firstRaw)) {
        trimmed.shift()
      }
    }
    if (trimmed.length > 1) {
      const lastRaw = trimmed[trimmed.length - 1].trim()
      if ((lastCounts.get(normEdge(lastRaw)) ?? 0) >= threshold || PAGE_COUNTER_RE.test(lastRaw)) {
        trimmed.pop()
      }
    }
    return trimmed.join('\n')
  })
}

/*
 * Penjelasan tambahan untuk withTimeout (fungsi privat, generik <T>).
 * `<T>` = parameter tipe generik: fungsi ini bekerja untuk Promise berisi tipe apa pun, dan hasilnya bertipe sama.
 * Cara kerja: membuat Promise `timeout` yang menolak (reject) setelah `ms` milidetik, lalu Promise.race
 *   (balapan) antara pekerjaan `p` dan `timeout`: siapa yang selesai/menolak duluan menentukan hasil.
 *   `.finally(() => clearTimeout(timer))` membatalkan penghitung waktu supaya tidak tersisa (kebocoran timer).
 * Keterbatasan penting: ini TIDAK menghentikan `p`. Pekerjaan CPU yang sedang berjalan tetap lanjut di latar;
 *   itulah alasan jalur utama memakai worker thread yang bisa di-terminate. Fungsi ini hanya dipakai di jalur
 *   cadangan `readPages` (bila skrip worker tidak ditemukan).
 * Kalau diubah: tanpa clearTimeout, timer menggantung sampai habis walau pekerjaan sudah selesai.
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('pdf_parse_timeout')), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/*
 * Penjelasan tambahan untuk resolveWorkerScriptUrl (fungsi privat).
 * Mencari lokasi skrip worker. `import.meta.url` = alamat file modul ini saat berjalan (ES module, pengganti
 * __dirname di CommonJS). Dua kandidat dicoba berurutan:
 *   1. './pdf-parse-worker.mjs' di folder yang sama (saat dijalankan langsung dari sumber .ts lewat tsx, yaitu
 *      `npm run dev` dan `npm test`).
 *   2. '../../services/pdf-parse-worker.mjs' (saat dijalankan dari hasil build di dist/services/, karena tsc
 *      tidak menyalin file .mjs; Dockerfile menyalinnya ke /app/services).
 * Nilai kembali: URL skrip yang ada, atau null bila keduanya tidak ada (-> jalur cadangan tanpa worker).
 */
function resolveWorkerScriptUrl(): URL | null {
  const direct = new URL('./pdf-parse-worker.mjs', import.meta.url)
  if (existsSync(direct)) return direct
  const fromDist = new URL('../../services/pdf-parse-worker.mjs', import.meta.url)
  if (existsSync(fromDist)) return fromDist
  return null
}

/*
 * Penjelasan tambahan untuk parsePdfInWorker (JSDoc asli tepat di bawah).
 *
 * Parameter:
 *   buffer - isi PDF (sudah lolos assertPdfUpload).
 *   opts   - semuanya opsional (bawaan `= {}`): timeoutMs (bawaan 20 detik), maxPages (bawaan 25), workerUrl
 *            (hanya diisi tes untuk menunjuk skrip lain).
 * Nilai kembali: Promise<string[]> = teks per halaman yang sudah dirapikan dan divalidasi (finalizePages).
 * Langkah kerja:
 *   1. Tentukan lokasi skrip. Tidak ditemukan -> jalankan `readPages` di thread utama dengan withTimeout
 *      (cadangan; timeout di jalur ini tidak benar-benar menghentikan pekerjaan).
 *   2. Buat Worker baru dengan workerData { buffer (disalin ke Uint8Array), maxPages }.
 *   3. Pasang pewaktu: lewat timeoutMs -> `worker.terminate()` lalu tolak dengan galat 'pdf_parse_timeout'.
 *   4. Dengarkan 3 kejadian worker, masing-masing hanya sekali (`once`) dan hanya bila belum `settled`:
 *        - 'message' : worker melapor. ok -> resolve; errorCode 'pdf_too_long' -> LinkedInImportError 422;
 *                      selain itu -> galat umum bernama errorName dari worker.
 *        - 'error'   : galat tak tertangani di worker -> tolak dengan galat itu.
 *        - 'exit'    : worker mati sebelum melapor -> tolak 'pdf_worker_exited_<kode>'.
 *      Flag `settled` mencegah Promise diselesaikan dua kali (mis. timeout lalu exit akibat terminate).
 *   5. Setelah worker melapor, ubah hasil menjadi teks: bila ada `itemsPerPage`, tiap halaman disusun ulang dengan
 *      reconstructPageTextFromItems; bila tidak, pakai `fallbackPages` (teks polos).
 *   6. finalizePages: buang header/footer berulang dan pastikan masih ada teks yang layak.
 * Efek samping: membuat dan menghentikan thread; tidak menulis disk/DB.
 * Kalau diubah: menghapus `settled` dapat memanggil resolve/reject berulang (aman bagi Promise, tetapi clearTimeout
 *   dan terminate bisa terpanggil di waktu yang salah). Memperbesar timeoutMs membiarkan PDF berat menahan satu
 *   thread lebih lama; memperkecilnya menolak PDF yang sah tetapi besar.
 */
/**
 * Jalankan penguraian PDF di worker thread terpisah agar timeout benar-benar menghentikan pekerjaan CPU
 * lewat `worker.terminate()` (audit 47.1 P2-6).
 */
export async function parsePdfInWorker(
  buffer: Buffer,
  opts: { timeoutMs?: number; maxPages?: number; workerUrl?: URL } = {}
): Promise<string[]> {
  const scriptUrl = opts.workerUrl ?? resolveWorkerScriptUrl()
  // Cadangan tanpa worker: baca langsung di thread ini (timeout hanya "menolak", tidak menghentikan pekerjaan).
  if (!scriptUrl) {
    return withTimeout(readPages(buffer, opts.maxPages ?? PDF_MAX_PAGES), opts.timeoutMs ?? PDF_PARSE_TIMEOUT_MS)
  }

  const timeoutMs = opts.timeoutMs ?? PDF_PARSE_TIMEOUT_MS
  const maxPages = opts.maxPages ?? PDF_MAX_PAGES

  // Membungkus kejadian-kejadian worker (berbasis event) menjadi satu Promise supaya bisa di-`await`.
  const raw = await new Promise<{ itemsPerPage?: PdfTextItem[][]; fallbackPages?: string[] }>((resolve, reject) => {
    const worker = new Worker(scriptUrl, {
      // workerData disalin (structured clone) ke thread worker; `new Uint8Array(buffer)` memberi tipe yang pasti.
      workerData: { buffer: new Uint8Array(buffer), maxPages },
    })
    // `settled` = penanda "Promise ini sudah diputuskan", agar hanya SATU dari (pesan / error / exit / timeout) yang berlaku.
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      // `void ... .catch(() => {})`: terminate() mengembalikan Promise; galatnya sengaja diabaikan dan tidak ditunggu.
      void worker.terminate().catch(() => {})
      reject(new Error('pdf_parse_timeout'))
    }, timeoutMs)

    // `once` = pendengar yang dilepas otomatis setelah dipanggil satu kali.
    worker.once('message', (msg: any) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (msg?.ok) {
        resolve({ itemsPerPage: msg.itemsPerPage, fallbackPages: msg.fallbackPages })
      } else if (msg?.errorCode === 'pdf_too_long') {
        reject(
          new LinkedInImportError(
            422,
            'pdf_too_long',
            `PDF terlalu panjang (${msg.numPages} halaman). Profil LinkedIn biasanya kurang dari ${maxPages} halaman.`
          )
        )
      } else {
        // Object.assign(error, { name }) mengganti `name` galat dengan nama asli dari worker, supaya log memuat nama aslinya.
        reject(Object.assign(new Error(msg?.errorName ?? 'pdf_worker_error'), { name: msg?.errorName ?? 'Error' }))
      }
    })
    worker.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    worker.once('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`pdf_worker_exited_${code}`))
    })
  })

  // Dua kemungkinan bentuk hasil worker: potongan berkoordinat (utama) atau teks polos per halaman (cadangan).
  const rawPages = Array.isArray(raw.itemsPerPage)
    ? raw.itemsPerPage.map((pageItems) => reconstructPageTextFromItems(pageItems))
    : (raw.fallbackPages ?? [])
  return finalizePages(rawPages)
}

/*
 * Penjelasan tambahan untuk finalizePages (fungsi privat).
 * Tahap akhir kedua jalur penguraian (worker dan cadangan). Parameter: rawPages - teks per halaman mentah.
 * Nilai kembali: larik halaman bersih. Melempar LinkedInImportError 422 'pdf_no_text' bila setelah header/footer
 *   dibuang jumlah karakter bukan-spasi kurang dari PDF_MIN_TEXT_CHARS (80) ATAU teks terdeteksi sampah
 *   (isGarbledPdfText). Lemparan ini yang memicu OCR di linkedin-import.service.ts (importFromPdf menangkap
 *   galat dengan kode 'pdf_no_text' lalu mencoba OCR).
 */
function finalizePages(rawPages: readonly string[]): string[] {
  const pages = stripRepeatedHeadersFooters(rawPages)
  const chars = pages.join('').replace(/\s+/g, '').length
  if (chars < PDF_MIN_TEXT_CHARS || isGarbledPdfText(pages)) {
    throw new LinkedInImportError(422, 'pdf_no_text', PDF_NO_TEXT_MESSAGE)
  }
  return pages
}

/*
 * Penjelasan tambahan untuk extractPdfPages (JSDoc asli tepat di bawah). Ini PINTU MASUK utama file ini.
 * Parameter: buffer - PDF yang sudah divalidasi. Nilai kembali: teks per halaman.
 * Pemetaan galat: LinkedInImportError (mis. pdf_too_long, pdf_no_text) dilempar ulang apa adanya; galat lain apa
 *   pun (PDF rusak, berkata sandi, timeout, worker mati) diubah menjadi 422 'pdf_unreadable'. Log hanya mencatat
 *   NAMA galat karena pesan pustaka bisa memuat potongan isi CV (privasi).
 * Dipanggil oleh: LinkedInImportService.importFromPdf (services/linkedin-import.service.ts).
 * Kalau diubah: bila `console.warn` diganti mencatat `e.message`, isi PDF pengguna bisa bocor ke log.
 */
/** Teks per halaman. Galat pustaka (PDF rusak, berkata sandi, terlalu panjang) menjadi LinkedInImportError 422. */
export async function extractPdfPages(buffer: Buffer): Promise<string[]> {
  try {
    return await parsePdfInWorker(buffer, { timeoutMs: PDF_PARSE_TIMEOUT_MS, maxPages: PDF_MAX_PAGES })
  } catch (e) {
    if (e instanceof LinkedInImportError) throw e
    // Pesan pustaka bisa memuat potongan isi berkas; hanya nama galatnya yang dicatat.
    console.warn(`[linkedin-import] PDF tidak terbaca (${(e as Error)?.name ?? 'Error'})`)
    throw new LinkedInImportError(422, 'pdf_unreadable', 'PDF tidak bisa dibaca. PDF yang rusak atau dikunci kata sandi tidak didukung.')
  }
}

/*
 * Penjelasan tambahan untuk readPages (fungsi privat): jalur CADANGAN tanpa worker thread.
 * Dipakai hanya bila skrip pdf-parse-worker.mjs tidak ditemukan (resolveWorkerScriptUrl mengembalikan null).
 * Isinya mengulang logika worker, tetapi berjalan di thread utama dan langsung memanggil finalizePages.
 * Parameter: buffer (PDF), maxPages (bawaan 25). Nilai kembali: teks per halaman. Galat: LinkedInImportError
 *   422 'pdf_too_long' bila halaman melebihi batas; galat pustaka lain dibiarkan naik ke extractPdfPages.
 * Efek samping: memuat PDF ke memori pdf.js lalu melepasnya di `finally`.
 */
async function readPages(buffer: Buffer, maxPages = PDF_MAX_PAGES): Promise<string[]> {
  // Salinan, karena pdf.js boleh melepas buffer yang diberikan.
  const pdf = await getDocumentProxy(new Uint8Array(buffer))
  try {
    if (pdf.numPages > maxPages) {
      throw new LinkedInImportError(422, 'pdf_too_long', `PDF terlalu panjang (${pdf.numPages} halaman). Profil LinkedIn biasanya kurang dari ${maxPages} halaman.`)
    }
    let pages: string[] | null = null
    try {
      // `as any`: tipe pustaka tidak cocok persis dengan objek pdf; dipaksa agar TypeScript diam (perilaku runtime sama).
      const itemsRes = await extractTextItems(pdf as any)
      if (Array.isArray(itemsRes?.items) && itemsRes.items.length > 0) {
        pages = itemsRes.items.map((pageItems) => reconstructPageTextFromItems(pageItems))
      }
    } catch {
      // Gagal mengambil potongan berkoordinat: bukan fatal, jatuh ke teks polos di bawah.
      pages = null
    }
    if (!pages) {
      const { text } = await extractText(pdf, { mergePages: false })
      pages = Array.isArray(text) ? text : [String(text ?? '')]
    }
    return finalizePages(pages)
  } finally {
    try {
      // `pdf as unknown as {...}`: konversi tipe dua langkah; method destroy() ada saat runtime tetapi tidak di tipe pustaka.
      await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.()
    } catch {
      // membersihkan memori saja; kegagalannya tidak mengubah hasil
    }
  }
}
