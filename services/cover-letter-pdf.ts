// services/cover-letter-pdf.ts: pembuat berkas PDF dari teks surat lamaran, tanpa pustaka luar.
//
// CATATAN KHUSUS (alasan berkas ini hanya diberi komentar di blok paling atas)
// Tes tests/gel5-infra-crypto.test.ts (J5-10) membandingkan isi berkas ini dengan worker/src/lib/coverLetterPdf.ts setelah membuang deretan baris `//` di awal berkas.
// Komentar di tengah kode akan membuat kedua salinan berbeda dan tes gagal. Karena itu seluruh penjelasan ada di blok ini, dan kode di bawahnya tidak disentuh.
// Bila logika diubah, ubah juga salinan di worker.
// PEMBARUAN 10 Des 2026: sesudah catatan di atas ditulis, komentar rinci (Indonesia) juga ditambahkan DI DALAM kode, di atas tiap konstanta dan fungsi, pada KEDUA salinan dengan teks yang SAMA PERSIS.
// Tes J5-10 tetap lolos: yang dibandingkan adalah seluruh isi SESUDAH deretan baris `//` di awal berkas, jadi komentar di dalam kode boleh asalkan identik di backend dan worker.
// Bila Anda menambah atau mengubah komentar di dalam kode salah satu salinan, ubah juga salinan yang lain dengan teks yang sama. Deretan baris `//` di awal berkas (termasuk blok ini) boleh berbeda di kedua salinan.
//
// PERAN FILE
// Ekstensi browser kadang harus mengunggah surat lamaran sebagai berkas (kolom "Cover letter" berupa input file di portal). Surat yang disetujui pengguna tersimpan sebagai teks di `approval_requests.cover_letter`.
// `buildCoverLetterPdf(teks, { title })` mengubah teks itu menjadi dokumen PDF 1.4 (kembali berupa `Buffer`). Fungsinya murni: tidak membaca berkas, tidak memakai jaringan atau jam, dan tidak mencatat isi surat ke log (isi surat adalah data pribadi).
//
// POSISI DI ALUR APPLIFY
// - Dipanggil services/extension-documents.ts (`loadExtensionDocument`, untuk jenis `cover_letter`) yang melayani GET /api/extension/documents/:approvalId/:kind di api/routes/extension.ts. Ekstensi mengunduh PDF itu lalu menaruhnya di kolom unggah berkas portal.
// - Worker (Playwright) punya salinan sendiri, worker/src/lib/coverLetterPdf.ts, untuk jalur lamaran lewat server. Tes tests/cover-letter-pdf.test.ts memeriksa perilakunya.
//
// ANALOGI LARAVEL
// Mirip helper kecil yang memanggil dompdf (`Pdf::loadHTML(...)->output()`), tetapi ditulis tangan: tata letak dan struktur PDF dibuat langsung supaya tidak ada dependensi dan hasilnya sama di backend maupun worker.
//
// DAFTAR ISI (urutan di berkas)
// - CoverLetterPdfOptions, MAX_COVER_LETTER_CHARS: opsi dan batas masukan (20.000 karakter; sisanya dibuang).
// - PDF_PAGE_WIDTH, PDF_PAGE_HEIGHT, PDF_MARGIN, PDF_FONT_SIZE, PDF_LEADING, FIRST_BASELINE, LINES_PER_PAGE, MAX_LINE_UNITS, MAX_BLANK_RUN: ukuran halaman dan tata letak.
// - HELVETICA_WIDTHS, glyphWidth, unitsOf, textWidthPt: lebar huruf Helvetica (tabel AFM Adobe, satuan 1/1000 ukuran huruf).
// - WIN_ANSI_EXTRA, STAND_IN, isDropped, isSpaceLike, isLineBreak, toWinAnsiLines: normalisasi teks Unicode ke WinAnsi (Windows-1252).
// - escapePdfText: pelolosan karakter khusus string PDF.
// - breakWord, wrapLine, layoutPages: pemotongan baris dan pembagian halaman.
// - pageStream, cleanTitle, buildCoverLetterPdf: isi halaman, judul dokumen, dan perakit PDF.
//
// CARA KERJA (ringkas, sesuai kode)
// 1. Ukuran: A4 = 595 x 842 poin, margin 72 poin, huruf Helvetica 11 poin (font standar Type1 dengan WinAnsiEncoding, jadi tidak ada font yang ditanam), jarak antarbaris 15 poin.
//    Baris pertama di y = 842 - 72 - 11 = 759; jumlah baris per halaman = floor((759 - 72) / 15) + 1 = 46. Lebar baris = 451 poin = 41.000 satuan AFM pada 11 poin.
// 2. `toWinAnsiLines`: teks dinormalkan NFC, dipotong di 20.000 karakter, lalu dipecah per baris. CRLF dihitung satu pemisah; tab menjadi empat spasi; spasi Unicode aneh menjadi spasi biasa;
//    karakter kontrol, lebar-nol, dan tanda gabung dibuang; karakter WinAnsi tambahan (kutip lengkung, tanda pisah, euro) dipetakan ke kodenya (128 sampai 159); beberapa lambang (ligatur "fi", minus Unicode) diganti padanan sederhana; sisanya menjadi "?".
// 3. `wrapLine`: kata dipotong ke baris menurut lebar huruf sebenarnya (bukan jumlah karakter). Kata yang lebih lebar dari satu baris dipecah dengan `breakWord`. Baris kosong tetap satu baris kosong.
// 4. `layoutPages`: baris kosong beruntun dibatasi dua, baris kosong di awal dan di akhir dibuang, tidak ada halaman yang dimulai dengan baris kosong, halaman penuh langsung dipotong; teks kosong tetap menghasilkan satu halaman kosong.
// 5. `buildCoverLetterPdf`: objek PDF disusun berurutan (1 Catalog, 2 Pages, 3 Font, lalu tiap halaman = satu objek Page dan satu aliran isi, dan terakhir kamus Info bila ada judul).
//    Tabel `xref` (daftar posisi byte tiap objek) dihitung dari panjang string. Itu benar karena seluruh isi ASCII; karakter di atas 126 ditulis sebagai escape oktal (`\ddd`) oleh `escapePdfText`. Satu-satunya byte non-ASCII adalah komentar biner di baris kedua (kepala berkas),
//    dan hasil akhirnya dikodekan `latin1` agar satu karakter tetap satu byte.
//
// PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
// 1. Kenapa PDF dibuat sendiri, bukan pakai pustaka? Surat hanya teks polos, jadi tata letak sederhana cukup. Tanpa dependensi berarti tidak ada kerentanan pihak ketiga, hasil identik di backend dan worker, dan mudah diuji.
// 2. Apa batasnya? Huruf di luar Windows-1252 (misalnya aksara Mandarin atau Arab) menjadi "?", tidak ada format tebal atau miring, dan surat dipotong di 20.000 karakter. Cukup untuk surat lamaran berbahasa Indonesia atau Inggris.
// 3. Kenapa lebar kata dihitung dari tabel? Helvetica proporsional ("i" lebih sempit dari "m"); menghitung karakter akan membuat baris terlalu panjang atau pendek. Tabel lebar standar Adobe memberi pemotongan baris yang sama dengan pemampil PDF.
// 4. Apakah isi surat dicatat di log? Tidak. Berkas ini tidak memanggil log apa pun.
// Port of worker/src/lib/coverLetterPdf.ts (24 November 2026), copied as is so the two files can be compared with a plain diff.
// Keep them in step: a change to the layout in one place belongs in the other (tests/cover-letter-pdf.test.ts mirrors the worker's).
// Cover letter text -> PDF 1.4, without any dependency. Pure: no file, no network, no clock.
// A4, Helvetica 11 pt (standard Type1 font, WinAnsiEncoding, so nothing is embedded), 72 pt margins, word wrap by the
// real width of each glyph (standard Helvetica AFM widths), blank lines kept as paragraph breaks, new page when full.
// The text of a letter is personal data: nothing here logs it.

/**
 * CoverLetterPdfOptions: opsi pembuat PDF. Saat ini hanya satu: `title` (opsional, tanda `?`) = judul dokumen yang ditulis ke kamus Info PDF (/Title), teks polos dipotong 120 karakter (lihat `cleanTitle`).
 */
export interface CoverLetterPdfOptions {
  /** Document title (PDF Info /Title). Plain text, cut at 120 characters. */
  title?: string;
}

/** Longest input taken (in characters); the rest is dropped. A real cover letter is far shorter. */
// Kalau diubah: angka 20.000 memakai pemisah digit (`20_000` = 20000). Surat asli jauh lebih pendek; batas ini hanya pengaman agar masukan raksasa tidak membuat PDF raksasa. Menaikkannya menambah jumlah halaman maksimum, bukan mengubah tata letak.
export const MAX_COVER_LETTER_CHARS = 20_000;

// Ukuran halaman dan tata letak, dalam POIN PDF (1 poin = 1/72 inci): lebar 595 dan tinggi 842 = kertas A4; margin 72 poin = 1 inci di semua sisi; huruf 11 poin; jarak antarbaris (leading) 15 poin. Kalau diubah: semua angka turunan di bawah (FIRST_BASELINE, LINES_PER_PAGE, MAX_LINE_UNITS) ikut berubah otomatis karena dihitung dari konstanta ini.
export const PDF_PAGE_WIDTH = 595;
export const PDF_PAGE_HEIGHT = 842;
export const PDF_MARGIN = 72;
export const PDF_FONT_SIZE = 11;
export const PDF_LEADING = 15;

/** Baseline of the first line, and how many lines fit between the margins. */
// Sistem koordinat PDF berpangkal di POJOK KIRI BAWAH dan sumbu y naik ke atas. Garis dasar baris pertama = tinggi halaman - margin atas - ukuran huruf = 842 - 72 - 11 = 759.
const FIRST_BASELINE = PDF_PAGE_HEIGHT - PDF_MARGIN - PDF_FONT_SIZE;
// Jumlah baris per halaman: ruang dari baris pertama (y = 759) sampai margin bawah (y = 72) dibagi jarak antarbaris 15, dibulatkan ke bawah (45), ditambah 1 untuk baris pertama sendiri = 46.
export const LINES_PER_PAGE = Math.floor((FIRST_BASELINE - PDF_MARGIN) / PDF_LEADING) + 1;
/** Line width in AFM units (1/1000 of the font size): the 451 pt between the margins, at 11 pt. */
// Lebar baris maksimal dalam satuan AFM (1/1000 ukuran huruf): lebar teks (595 - 2 x 72 = 451 poin) x 1000 / 11 = 41.000 satuan.
const MAX_LINE_UNITS = Math.floor(((PDF_PAGE_WIDTH - 2 * PDF_MARGIN) * 1000) / PDF_FONT_SIZE);
/** Longest run of blank lines kept between two paragraphs. */
// Paling banyak dua baris kosong beruntun dipertahankan antar paragraf; selebihnya dibuang (lihat `layoutPages`).
const MAX_BLANK_RUN = 2;

/**
 * HELVETICA_WIDTHS: tabel lebar huruf Helvetica standar (dari Adobe AFM) dalam 1/1000 ukuran huruf, untuk kode WinAnsi 32 sampai 255, enam belas angka per baris. Komentar kecil berisi angka (32, 48, 64, dan seterusnya) di awal tiap baris menandai kode huruf pertama pada baris itu. Indeks angka untuk kode `c` adalah `c - 32`. Dipakai `glyphWidth`.
 *
 * Kalau diubah: angka-angka ini adalah data tetap dari standar Adobe; mengubahnya membuat pemotongan baris berbeda dari pemampil PDF (baris terlalu panjang keluar margin atau terlalu pendek).
 */
/**
 * Helvetica glyph widths (Adobe AFM, 1/1000 em) for the WinAnsiEncoding codes 32..255, sixteen per row.
 * Codes WinAnsi leaves undefined (127, 129, 141, 143, 144, 157) use the bullet width, like a PDF viewer does.
 */
const HELVETICA_WIDTHS: readonly number[] = [
  /* 32 */ 278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  /* 48 */ 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  /* 64 */ 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  /* 80 */ 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  /* 96 */ 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  /* 112 */ 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 350,
  /* 128 */ 556, 350, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350,
  /* 144 */ 350, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 350, 500, 667,
  /* 160 */ 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  /* 176 */ 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  /* 192 */ 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  /* 208 */ 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  /* 224 */ 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278,
  /* 240 */ 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

/**
 * glyphWidth: lebar satu huruf dalam satuan AFM. Kode di luar 32..255 memakai 556 (lebar angka) sebagai cadangan. Operator `? :` memilih antara tabel dan cadangan.
 */
/** Width of one WinAnsi code in AFM units. */
export const glyphWidth = (code: number): number => (code >= 32 && code <= 255 ? HELVETICA_WIDTHS[code - 32] : 556);

/**
 * unitsOf: lebar sebuah string (jumlah lebar tiap karakter) dalam satuan AFM. `charCodeAt(i)` memberi kode karakter; karena teks sudah dipetakan ke WinAnsi, satu karakter JavaScript = satu kode WinAnsi.
 */
/** Width of a string of WinAnsi characters, in AFM units. */
const unitsOf = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) n += glyphWidth(s.charCodeAt(i));
  return n;
};

/**
 * textWidthPt: lebar string dalam poin pada ukuran huruf dokumen = satuan AFM x 11 / 1000. Dipakai tes.
 */
/** Text width in points at the document font size. */
export const textWidthPt = (s: string): number => (unitsOf(s) * PDF_FONT_SIZE) / 1000;

/**
 * WIN_ANSI_EXTRA: peta (Map) dari titik kode Unicode di luar Latin-1 ke kode WinAnsi (Windows-1252) 128 sampai 159. Contoh: 0x20AC (tanda euro) ke 128, 0x2019 (kutip tunggal lengkung penutup) ke 146, 0x2013 (en dash) ke 150, 0x2014 (em dash) ke 151. Penulisan `0x20ac` adalah bilangan heksadesimal.
 */
/** Unicode characters outside Latin-1 that WinAnsi (Windows-1252) has at codes 128..159. */
const WIN_ANSI_EXTRA = new Map<number, number>([
  [0x20ac, 128], [0x201a, 130], [0x0192, 131], [0x201e, 132], [0x2026, 133], [0x2020, 134], [0x2021, 135],
  [0x02c6, 136], [0x2030, 137], [0x0160, 138], [0x2039, 139], [0x0152, 140], [0x017d, 142], [0x2018, 145],
  [0x2019, 146], [0x201c, 147], [0x201d, 148], [0x2022, 149], [0x2013, 150], [0x2014, 151], [0x02dc, 152],
  [0x2122, 153], [0x0161, 154], [0x203a, 155], [0x0153, 156], [0x017e, 158], [0x0178, 159],
]);

/**
 * STAND_IN: peta karakter Unicode lain yang punya padanan sederhana di WinAnsi: berbagai tanda hubung dan minus Unicode menjadi "-", prima menjadi kutip, dan ligatur (ff, fi, fl, ffi, ffl) menjadi huruf biasa.
 */
/** Other Unicode characters that have a plain WinAnsi stand-in. */
const STAND_IN = new Map<number, string>([
  [0x2010, "-"], [0x2011, "-"], [0x2012, "-"], [0x2212, "-"], [0x2032, "'"], [0x2033, '"'],
  [0xfb00, "ff"], [0xfb01, "fi"], [0xfb02, "fl"], [0xfb03, "ffi"], [0xfb04, "ffl"],
]);

/**
 * isDropped: apakah sebuah karakter dibuang tanpa pengganti: karakter kontrol (kode < 0x20, 0x7F sampai 0x9F), tanda hubung lunak (0xAD), karakter lebar nol dan penanda arah (0x200B sampai 0x200F, 0x202A sampai 0x202E, 0x2060), BOM (0xFEFF), tanda gabung aksen (0x0300 sampai 0x036F), dan selektor variasi (0xFE00 sampai 0xFE0F).
 */
/** Characters that carry no width or no sense in a letter: dropped without a replacement. */
const isDropped = (cp: number): boolean =>
  cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) ||
  cp === 0x2060 || cp === 0xfeff || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f);

/**
 * isSpaceLike: apakah karakter adalah variasi spasi Unicode (spasi tak terputus 0xA0, spasi lebar tertentu 0x2000 sampai 0x200A, 0x202F, 0x205F, spasi ideografis 0x3000) yang diganti satu spasi biasa.
 */
const isSpaceLike = (cp: number): boolean => cp === 0xa0 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x202f || cp === 0x205f || cp === 0x3000;
/**
 * isLineBreak: apakah karakter adalah pemisah baris: LF (0x0A), CR (0x0D), NEL (0x85), pemisah baris Unicode (0x2028), atau pemisah paragraf Unicode (0x2029).
 */
const isLineBreak = (cp: number): boolean => cp === 0x0a || cp === 0x0d || cp === 0x85 || cp === 0x2028 || cp === 0x2029;

/**
 * toWinAnsiLines: mengubah masukan menjadi daftar baris yang karakternya hanya kode WinAnsi (satu karakter JavaScript = satu byte PDF).
 *
 * Parameter: `input` teks apa pun (`unknown`; null dan undefined dianggap kosong). Nilai kembali: larik baris (minimal satu elemen, mungkin kosong).
 *
 * Langkah kerja:
 *   1. Ubah ke string dan normalkan ke bentuk NFC (huruf dan aksen digabung).
 *   2. Pecah menjadi karakter utuh (`Array.from` aman untuk karakter di luar BMP seperti emoji).
 *   3. Untuk tiap karakter (paling banyak MAX_COVER_LETTER_CHARS): pemisah baris menutup baris (CRLF dihitung satu); tab menjadi empat spasi; spasi Unicode menjadi spasi biasa; karakter yang dibuang dilewati; ASCII dan Latin-1 (0xA1 sampai 0xFF) dipakai apa adanya; karakter di WIN_ANSI_EXTRA dipetakan ke kodenya; karakter di STAND_IN diganti padanannya; sisanya menjadi "?".
 *   4. Baris terakhir selalu ditambahkan, jadi hasil minimal satu baris.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: urutan cabang `else if` penting. Pemisah baris, tab, dan spasi diperiksa SEBELUM `isDropped` supaya tidak ikut terbuang sebagai karakter kontrol.
 */
/**
 * Text as lines of WinAnsi characters (one JS character = one WinAnsi code). Line breaks are kept, a tab becomes four
 * spaces, control characters are dropped, characters WinAnsi lacks become "?". Input is cut at MAX_COVER_LETTER_CHARS.
 */
export function toWinAnsiLines(input: unknown): string[] {
  const lines: string[] = [];
  let cur = "";
  let count = 0;
  const text = String(input ?? "").normalize("NFC");
  // `Array.from(string)` memecah teks per titik kode Unicode (bukan per unit UTF-16), sehingga emoji dihitung satu karakter. `count` di loop membatasi jumlah karakter yang diproses.
  const chars = Array.from(text);
  for (let i = 0; i < chars.length && count < MAX_COVER_LETTER_CHARS; i++, count++) {
    // `cp` = titik kode Unicode karakter ini. `as number` meyakinkan TypeScript bahwa hasilnya bukan undefined (karakter pasti ada).
    const cp = chars[i].codePointAt(0) as number;
    if (isLineBreak(cp)) {
      if (cp === 0x0d && chars[i + 1] === "\n") i++; // CRLF is one break
      lines.push(cur);
      cur = "";
    } else if (cp === 0x09) {
      cur += "    ";
    } else if (isSpaceLike(cp)) {
      cur += " ";
    } else if (isDropped(cp)) {
      // nothing
    } else if (cp >= 0x20 && cp <= 0x7e) {
      cur += String.fromCharCode(cp);
    } else if (cp >= 0xa1 && cp <= 0xff) {
      cur += String.fromCharCode(cp);
    } else if (WIN_ANSI_EXTRA.has(cp)) {
      cur += String.fromCharCode(WIN_ANSI_EXTRA.get(cp) as number);
    } else if (STAND_IN.has(cp)) {
      cur += STAND_IN.get(cp);
    } else {
      cur += "?";
    }
  }
  lines.push(cur);
  return lines;
}

/**
 * escapePdfText: menyiapkan teks agar aman ditaruh di dalam string literal PDF `( ... )`.
 *
 * Aturan: backslash menjadi `\\`; kurung buka dan tutup diberi backslash di depannya (`\(` dan `\)`) karena kurung menutup string PDF; karakter di luar rentang 0x20 sampai 0x7E ditulis sebagai escape oktal tiga digit (`\ddd`, mis. huruf "é" kode 233 menjadi `\351`). Hasilnya murni ASCII, itulah yang membuat panjang string sama dengan jumlah byte dan tabel `xref` benar.
 *
 * Kalau diubah: bila escape kurung dihapus, surat yang memuat tanda kurung merusak struktur PDF (berkas tidak terbuka).
 */
/** One PDF literal string body: backslash and parentheses escaped, every byte above 126 as an octal escape (pure ASCII). */
export function escapePdfText(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) out += "\\\\";
    else if (c === 0x28) out += "\\(";
    else if (c === 0x29) out += "\\)";
    else if (c < 0x20 || c > 0x7e) out += "\\" + (c & 0xff).toString(8).padStart(3, "0");
    else out += s[i];
  }
  return out;
}

/**
 * breakWord: memotong satu kata yang lebih lebar dari satu baris penuh menjadi beberapa potongan yang masing-masing muat. Karakter ditambahkan satu per satu; bila penambahan akan melebihi MAX_LINE_UNITS, potongan sekarang ditutup dan potongan baru dimulai. Kondisi `cur &&` mencegah potongan kosong.
 */
/** Cut a word that is wider than a whole line into pieces that each fit. */
function breakWord(word: string): string[] {
  const pieces: string[] = [];
  let cur = "";
  let units = 0;
  for (const ch of word) {
    const w = glyphWidth(ch.charCodeAt(0));
    if (cur && units + w > MAX_LINE_UNITS) {
      pieces.push(cur);
      cur = "";
      units = 0;
    }
    cur += ch;
    units += w;
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/**
 * wrapLine: memotong satu baris paragraf menjadi beberapa baris sesuai lebar teks (pembungkusan kata, word wrap).
 *
 * Parameter: `line` satu baris (belum dibungkus). Nilai kembali: larik baris; baris kosong tetap menjadi satu baris kosong.
 *
 * Langkah kerja: pecah per spasi (spasi berulang dibuang lewat `filter(Boolean)`); untuk tiap kata hitung lebarnya (satuan AFM); kata yang lebih lebar dari satu baris dipecah `breakWord`; kata pertama baris baru langsung dipasang; kata berikutnya dipasang bila lebar sekarang + spasi + lebar kata masih <= MAX_LINE_UNITS, jika tidak baris ditutup dan kata itu memulai baris baru.
 *
 * Kalau diubah: pemotongan memakai lebar huruf sebenarnya, bukan jumlah karakter; mengganti ke jumlah karakter membuat baris yang banyak huruf lebar ("m", "w") keluar margin.
 */
/** Wrap one paragraph line to the text width. A blank line stays one blank line. */
export function wrapLine(line: string): string[] {
  const words = line.split(" ").filter(Boolean);
  if (words.length === 0) return [""];
  const spaceUnits = glyphWidth(32);
  const out: string[] = [];
  let cur = "";
  let curUnits = 0;
  for (const word of words) {
    const wordUnits = unitsOf(word);
    if (wordUnits > MAX_LINE_UNITS) {
      if (cur) out.push(cur);
      const pieces = breakWord(word);
      for (let k = 0; k < pieces.length - 1; k++) out.push(pieces[k]);
      cur = pieces[pieces.length - 1];
      curUnits = unitsOf(cur);
    } else if (!cur) {
      cur = word;
      curUnits = wordUnits;
    } else if (curUnits + spaceUnits + wordUnits <= MAX_LINE_UNITS) {
      cur += " " + word;
      curUnits += spaceUnits + wordUnits;
    } else {
      out.push(cur);
      cur = word;
      curUnits = wordUnits;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * layoutPages: mengubah teks menjadi halaman-halaman berisi baris yang sudah dibungkus.
 *
 * Parameter: `text` teks surat. Nilai kembali: larik halaman, tiap halaman larik baris (maksimal LINES_PER_PAGE).
 *
 * Langkah kerja: (1) tiap baris hasil `toWinAnsiLines` di-trim lalu dibungkus `wrapLine`; (2) baris kosong beruntun dibatasi MAX_BLANK_RUN, dan baris kosong di awal dibuang; (3) baris kosong di akhir dibuang; (4) baris dibagi ke halaman: halaman yang sudah berisi LINES_PER_PAGE baris langsung ditutup, dan tidak ada halaman yang DIMULAI dengan baris kosong; (5) teks kosong tetap menghasilkan satu halaman kosong.
 *
 * Kalau diubah: tanpa aturan (4) paragraf baru bisa dibuka dengan baris kosong di puncak halaman, yang tampak janggal.
 */
/** Text -> wrapped lines split over pages. No blank line starts a page, and no page is empty (except for empty text). */
export function layoutPages(text: unknown): string[][] {
  const wrapped: string[] = [];
  let blankRun = 0;
  for (const raw of toWinAnsiLines(text)) {
    for (const line of wrapLine(raw.trim())) {
      if (line === "") {
        // Baris kosong dilewati bila belum ada isi sama sekali (awal teks), atau bila sudah lebih dari MAX_BLANK_RUN berturut-turut. `++blankRun` menaikkan penghitung sebelum dibandingkan; penghitung direset ke 0 saat bertemu baris berisi.
        if (wrapped.length === 0 || ++blankRun > MAX_BLANK_RUN) continue;
      } else {
        blankRun = 0;
      }
      wrapped.push(line);
    }
  }
  while (wrapped.length > 0 && wrapped[wrapped.length - 1] === "") wrapped.pop();

  const pages: string[][] = [];
  let page: string[] = [];
  for (const line of wrapped) {
    if (page.length === 0 && line === "") continue;
    page.push(line);
    if (page.length === LINES_PER_PAGE) {
      pages.push(page);
      page = [];
    }
  }
  if (page.length > 0 || pages.length === 0) pages.push(page);
  return pages;
}

/**
 * pageStream: isi (content stream) satu halaman dalam bahasa operator PDF.
 *
 * Operator yang dipakai: `BT` mulai blok teks; `/F1 11 Tf` pilih font F1 ukuran 11; `15 TL` atur jarak antarbaris; `72 759 Td` pindah ke posisi awal (x = margin, y = baris pertama); `T*` pindah ke baris berikutnya; `(teks) Tj` tampilkan teks; `ET` akhiri blok teks. Baris pertama tidak didahului `T*`, dan baris kosong hanya `T*` (tanpa `Tj`).
 */
/** Content stream of one page: every line is shown, then the cursor moves one leading down. */
function pageStream(lines: string[]): string {
  const parts = ["BT", `/F1 ${PDF_FONT_SIZE} Tf`, `${PDF_LEADING} TL`, `${PDF_MARGIN} ${FIRST_BASELINE} Td`];
  lines.forEach((line, i) => {
    if (i > 0) parts.push("T*");
    if (line !== "") parts.push(`(${escapePdfText(line)}) Tj`);
  });
  parts.push("ET");
  return parts.join("\n");
}

/**
 * cleanTitle: membuat judul dokumen satu baris polos: dipetakan ke WinAnsi (`toWinAnsiLines`), disambung dengan spasi, spasi berulang diratakan, di-trim, dan dipotong 120 karakter.
 */
/** Plain one-line text for the Info dictionary. */
function cleanTitle(title: unknown): string {
  return toWinAnsiLines(title).join(" ").replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * buildCoverLetterPdf: merakit dokumen PDF 1.4 dari teks surat.
 *
 * Parameter: `text` teks surat; `opts.title` judul dokumen (opsional). Nilai kembali: `Buffer` berisi byte PDF.
 *
 * Langkah kerja:
 *   1. Tata letak halaman (`layoutPages`) dan bersihkan judul.
 *   2. Susun badan objek PDF berurutan: objek 1 Catalog, 2 Pages (daftar halaman), 3 Font (Helvetica, tanpa font yang ditanam), lalu tiap halaman dua objek (Page lalu aliran isinya), dan terakhir kamus Info bila ada judul. Nomor objek Page ke-i = 4 + 2i.
 *   3. Tulis kepala `%PDF-1.4` dan satu baris komentar biner, lalu tiap objek sebagai "N 0 obj ... endobj", sambil mencatat posisi awal tiap objek (`offsets`).
 *   4. Tulis tabel `xref` (daftar posisi byte setiap objek; tiap entri tepat 20 byte), `trailer` (jumlah objek, objek akar, dan objek Info), `startxref` (posisi tabel), dan `%%EOF`.
 *   5. Ubah string menjadi `Buffer` berkode `latin1` supaya satu karakter tetap satu byte.
 *
 * Efek samping: tidak ada (tidak membaca atau menulis berkas, tidak memakai jaringan atau jam, tidak mencatat isi surat ke log).
 *
 * Kalau diubah: posisi byte dihitung dari `out.length`; ini benar hanya selama seluruh isi ASCII (karena itu `escapePdfText` menulis karakter di atas 126 sebagai escape oktal) dan hasil akhirnya dikodekan `latin1`. Mengganti ke `utf8` merusak tabel xref bila ada karakter non-ASCII pada baris biner.
 */
/**
 * The letter as a PDF 1.4 document. Object layout: 1 Catalog, 2 Pages, 3 Font, then a Page and its content stream per
 * page, and the Info dictionary last when a title is given. Every byte is ASCII except the binary comment of the header
 * line, so string offsets are byte offsets and the xref table is exact.
 */
export function buildCoverLetterPdf(text: string, opts: CoverLetterPdfOptions = {}): Buffer {
  const pages = layoutPages(text);
  const title = cleanTitle(opts.title);

  const bodies: string[] = [];
  // Nomor objek PDF untuk halaman ke-i (mulai 0): objek 1 sampai 3 dipakai Catalog, Pages, Font, lalu tiap halaman memakai dua nomor (halaman, isi), jadi 4, 6, 8, dan seterusnya.
  const pageObj = (i: number) => 4 + 2 * i;
  bodies.push("<< /Type /Catalog /Pages 2 0 R >>");
  bodies.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(" ")}] /Count ${pages.length} >>`);
  bodies.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  pages.forEach((lines, i) => {
    bodies.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`
    );
    const stream = pageStream(lines);
    bodies.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  // Nomor objek Info = nomor berikutnya sesudah semua objek yang sudah ada (nomor objek dimulai dari 1). Bernilai 0 bila tidak ada judul, sehingga trailer tidak menyebut /Info.
  const infoRef = title ? bodies.length + 1 : 0;
  if (title) bodies.push(`<< /Title (${escapePdfText(title)}) >>`);

  // Kepala berkas: versi PDF, lalu baris komentar berisi empat karakter di atas kode 127 (tanda "biner") supaya program pengangkut berkas memperlakukannya sebagai biner, bukan teks. Karakter ini satu-satunya yang non-ASCII di seluruh keluaran.
  let out = "%PDF-1.4\n%âãÏÓ\n";
  const offsets: number[] = [];
  bodies.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  // Tabel xref: bagian "0 N" artinya N entri mulai dari nomor 0; entri 0 adalah entri "free" bawaan (posisi 0000000000, generasi 65535, tanda `f`). Tiap entri terdiri dari posisi 10 digit, generasi 5 digit, tanda `n`, dan akhir baris sehingga tepat 20 byte.
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R${infoRef ? ` /Info ${infoRef} 0 R` : ""} >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(out, "latin1");
}
