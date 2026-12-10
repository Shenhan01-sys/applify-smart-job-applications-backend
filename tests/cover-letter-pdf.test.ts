// Tes unit untuk services/cover-letter-pdf.ts: pembuat PDF surat lamaran dari teks polos, tanpa pustaka PDF (menulis struktur PDF 1.4 sendiri).
// Yang dijamin: struktur PDF sah (header, xref akurat, trailer), pembagian halaman A4, escape karakter khusus, penyandian WinAnsi untuk huruf Latin dan tanda baca Indonesia, serta batas masukan.
// Tes pdftotext hanya jalan bila alat itu terpasang (bila tidak, dilewati). Padanan Laravel: unit test generator PDF (dompdf). Jalankan: npx tsx --test tests/cover-letter-pdf.test.ts
import { test } from "node:test";  // Impor test dari node:test
import assert from "node:assert/strict";  // Impor assert dari node:assert/strict
import { spawnSync } from "node:child_process";  // Impor spawnSync dari node:child_process
import { mkdtemp, rm, writeFile } from "node:fs/promises";  // Impor mkdtemp, rm, writeFile dari node:fs/promises
import { tmpdir } from "node:os";  // Impor tmpdir dari node:os
import path from "node:path";  // Impor path dari node:path
import {  // Impor pembuat PDF dan fungsi bantunya
  LINES_PER_PAGE,  // Impor LINES_PER_PAGE
  MAX_COVER_LETTER_CHARS,  // Impor MAX_COVER_LETTER_CHARS
  PDF_MARGIN,  // Impor PDF_MARGIN
  PDF_PAGE_WIDTH,  // Impor PDF_PAGE_WIDTH
  buildCoverLetterPdf,  // Impor buildCoverLetterPdf
  escapePdfText,  // Impor escapePdfText
  glyphWidth,  // Impor glyphWidth
  layoutPages,  // Impor layoutPages
  textWidthPt,  // Impor textWidthPt
  toWinAnsiLines,  // Impor toWinAnsiLines
} from "../services/cover-letter-pdf.js";  // Sumber impor: ../services/cover-letter-pdf.js

/**
 * Pembuat PDF surat lamaran (port dari worker/tests/cover-letter-pdf.test.ts, tanpa bagian berkas sementara).
 * Tidak ada jaringan. Bila pdftotext ada di mesin ini, hasilnya ikut dibaca ulang; bila tidak, tes itu dilewati.
 */

const text = (pdf: Buffer): string => pdf.toString("latin1");  // Pembantu: baca byte PDF sebagai teks latin1 supaya bisa dicari dengan regex
const PARA =  // Paragraf contoh untuk mengisi halaman
  "Dengan hormat, saya tertarik pada posisi Backend Engineer di perusahaan Anda. Selama tiga tahun terakhir saya membangun layanan " +
  "yang melayani jutaan permintaan per hari, dan saya ingin membawa pengalaman itu ke tim Anda.";

// ───────────────────────────────────────────────────────────── struktur PDF

// Tes: PDF dimulai dengan %PDF-1.4, diakhiri %%EOF, ukuran A4, font Helvetica WinAnsi
test("PDF: dimulai %PDF-1.4, diakhiri %%EOF, A4, Helvetica WinAnsi", () => {
  const s = text(buildCoverLetterPdf("Halo dunia"));  // Panggil text
  assert.ok(s.startsWith("%PDF-1.4\n"));  // Cek: s.startsWith("%PDF-1.4\n") bernilai benar
  assert.ok(s.endsWith("%%EOF"));  // Cek: s.endsWith("%%EOF") bernilai benar
  assert.match(s, /\/MediaBox \[0 0 595 842\]/);  // Cek: s cocok dengan pola /\/MediaBox \[0 0 595 842\]/
  assert.match(s, /\/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/);  // Cek: s cocok dengan pola /\/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/
  assert.match(s, /\/Type \/Font \/Subtype \/Type1/);  // Cek: s cocok dengan pola /\/Type \/Font \/Subtype \/Type1/
  assert.match(s, /BT\n\/F1 11 Tf\n15 TL\n72 759 Td\n\(Halo dunia\) Tj\nET/);  // Cek: s cocok dengan pola /BT\n\/F1 11 Tf\n15 TL\n72 759 Td\n\(Halo dunia\) Tj\nET/
});

// Tes: tabel xref akurat; setiap offset menunjuk ke "N 0 obj" dan startxref menunjuk ke xref
test("PDF: tabel xref akurat, tiap offset menunjuk ke 'N 0 obj', startxref menunjuk ke 'xref'", () => {
  const pdf = buildCoverLetterPdf(Array.from({ length: 30 }, () => PARA).join("\n\n"), { title: "Cover Letter - Budi" });  // Panggil buildCoverLetterPdf
  const s = text(pdf);  // Panggil text
  assert.equal(pdf.length, s.length, "satu karakter = satu byte");  // Cek: pdf.length sama dengan s.length (satu karakter = satu byte)
  const startxref = Number(/startxref\n(\d+)\n%%EOF$/.exec(s)?.[1]);
  assert.equal(s.slice(startxref, startxref + 4), "xref");  // Cek: s.slice(startxref, startxref + 4) sama dengan "xref"
  const head = /xref\n0 (\d+)\n/.exec(s.slice(startxref));
  const size = Number(head?.[1]);
  assert.ok(size > 4);  // Cek: size > 4 bernilai benar
  const entries = s.slice(startxref + head![0].length, s.indexOf("trailer")).split("\n").filter(Boolean);  // Panggil s.slice
  assert.equal(entries.length, size);  // Cek: entries.length sama dengan size
  assert.equal(entries[0], "0000000000 65535 f ");  // Cek: entries[0] sama dengan "0000000000 65535 f "
  assert.ok(entries.every((e) => e.length === 19), "tiap entri 20 byte dengan akhir baris");  // Cek: entries.every((e) => e.length === 19) bernilai benar (tiap entri 20 byte dengan akhir baris)
  entries.slice(1).forEach((e, i) => {
    const off = Number(e.slice(0, 10));
    assert.match(e, /^\d{10} 00000 n $/);  // Cek: e cocok dengan pola /^\d{10} 00000 n $/
    assert.ok(s.slice(off).startsWith(`${i + 1} 0 obj\n`), `objek ${i + 1} di offset ${off}`);  // Cek: s.slice(off).startsWith(`${i + 1} 0 obj\n`) bernilai benar
  });
  assert.match(s, new RegExp(`trailer\\n<< /Size ${size} /Root 1 0 R /Info \\d+ 0 R >>`));  // Cek: s cocok dengan pola new RegExp(`trailer\\n<< /Size ${size} /Root 1 0 R /Info \\d+ 0 R >>`)
  // /Length tiap aliran cocok dengan isinya
  for (const m of s.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) assert.equal(Number(m[1]), m[2].length);
});

// Tes: teks panjang jadi beberapa halaman, tiap halaman tidak lebih dari LINES_PER_PAGE baris
test("PDF: teks panjang jadi beberapa halaman, tiap halaman tidak lebih dari LINES_PER_PAGE baris", () => {
  const s = text(buildCoverLetterPdf(Array.from({ length: 30 }, () => PARA).join("\n\n")));  // Panggil text
  const pages = [...s.matchAll(/\/Type \/Page /g)].length;
  assert.ok(pages > 1, `halaman: ${pages}`);  // Cek: pages > 1 bernilai benar
  assert.match(s, new RegExp(`/Count ${pages} >>`));  // Cek: s cocok dengan pola new RegExp(`/Count ${pages} >>`)
  assert.equal(LINES_PER_PAGE, 46);  // Cek: LINES_PER_PAGE sama dengan 46
  for (const m of s.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {  // Ulangi untuk tiap data uji
    const lines = (m[1].match(/^T\*$/gm) ?? []).length + 1; // the first line has no T*
    assert.ok(lines <= LINES_PER_PAGE, `baris: ${lines}`);  // Cek: lines <= LINES_PER_PAGE bernilai benar
  }
  assert.equal([...s.matchAll(/\/Type \/Page /g)].length, layoutPages(Array.from({ length: 30 }, () => PARA).join("\n\n")).length);
});

// Tes: teks pendek satu halaman; teks kosong tetap PDF sah satu halaman
test("PDF: teks pendek satu halaman; teks kosong tetap PDF sah satu halaman", () => {
  assert.equal([...text(buildCoverLetterPdf(PARA)).matchAll(/\/Type \/Page /g)].length, 1);  // Cek: [...text(buildCoverLetterPdf(PARA)).matchAll(/\/Type \/Page /g)].length sama dengan 1
  const empty = text(buildCoverLetterPdf(""));  // Panggil text
  assert.equal([...empty.matchAll(/\/Type \/Page /g)].length, 1);  // Cek: [...empty.matchAll(/\/Type \/Page /g)].length sama dengan 1
  assert.ok(empty.startsWith("%PDF-1.4") && empty.endsWith("%%EOF"));  // Cek: empty.startsWith("%PDF-1.4") && empty.endsWith("%%EOF") bernilai benar
  assert.ok(!empty.includes("/Info"), "tanpa judul tidak ada /Info");  // Cek: empty.includes("/Info") bernilai salah (tanpa judul tidak ada /Info)
});

// Tes: judul masuk ke /Info, di-escape, dan dipotong 120 karakter
test("PDF: judul masuk ke /Info, ter-escape, dipotong 120 karakter", () => {
  const s = text(buildCoverLetterPdf("x", { title: "Surat (Budi) \\ Uji" }));  // Panggil text
  assert.match(s, /<< \/Title \(Surat \\\(Budi\\\) \\\\ Uji\) >>/);  // Cek: s cocok dengan pola /<< \/Title \(Surat \\\(Budi\\\) \\\\ Uji\) >>/
  assert.match(text(buildCoverLetterPdf("x", { title: "t".repeat(300) })), new RegExp(`/Title \\(t{120}\\)`));
});

// ───────────────────────────────────────────────────────────── teks dan penyandian

// Tes: kurung dan garis miring terbalik di-escape
test("kurung dan garis miring terbalik di-escape", () => {
  const s = text(buildCoverLetterPdf("Teks (dalam kurung) dan C:\\folder"));  // Panggil text
  assert.ok(s.includes("(Teks \\(dalam kurung\\) dan C:\\\\folder) Tj"));  // Cek: s.includes("(Teks \\(dalam kurung\\) dan C:\\\\folder) Tj") bernilai benar
  assert.equal(escapePdfText("a(b)c\\d"), "a\\(b\\)c\\\\d");  // Cek: escapePdfText("a(b)c\\d") sama dengan "a\\(b\\)c\\\\d"
});

// Tes: tanda petik lengkung, tanda pisah, elipsis, dan huruf Latin-1 tersandi tanpa galat
test("teks Indonesia dengan tanda petik lengkung, tanda pisah, elipsis dan huruf Latin-1 tersandi tanpa error", () => {
  const input = "Saya “siap” bekerja – ‘cepat’ — dan rapi… • Café, ñandú, über, Zoë, 5 € (100%)";
  const pdf = buildCoverLetterPdf(input);  // Panggil buildCoverLetterPdf
  const s = text(pdf);  // Panggil text
  assert.ok(s.startsWith("%PDF-1.4"));  // Cek: s.startsWith("%PDF-1.4") bernilai benar
  // WinAnsi: “ 147, ” 148, ‘ 145, ’ 146, – 150, — 151, … 133, • 149, é 233, ñ 241, ü 252, ë 235, € 128
  for (const oct of ["\\223", "\\224", "\\221", "\\226", "\\227", "\\205", "\\225", "\\351", "\\361", "\\374", "\\353", "\\200"]) {
    assert.ok(s.includes(oct), `harus memuat ${oct}`);  // Cek: s.includes(oct) bernilai benar
  }
  // Isi aliran murni ASCII (byte tinggi ditulis sebagai escape oktal)
  for (const m of s.matchAll(/stream\n([\s\S]*?)\nendstream/g)) assert.ok(/^[\x20-\x7e\n]*$/.test(m[1]));
  assert.deepEqual(toWinAnsiLines(input).map((l) => [...l].map((c) => c.charCodeAt(0)).slice(5, 11)), [[147, 115, 105, 97, 112, 148]]);
});

// Tes: karakter di luar WinAnsi jadi tanda tanya, satu per karakter
test("karakter di luar WinAnsi jadi '?', satu per karakter (emoji satu '?')", () => {
  assert.deepEqual(toWinAnsiLines("日本 😀 ok"), ["?? ? ok"]);  // Cek: toWinAnsiLines("日本 😀 ok") berisi sama persis dengan ["?? ? ok"]
  assert.deepEqual(toWinAnsiLines("a\u0301b"), ["\u00e1b"], "huruf + tanda gabung disatukan lebih dulu (NFC)");  // Cek: toWinAnsiLines("a\u0301b") berisi sama persis dengan ["\u00e1b"] (huruf + tanda gabung disatukan lebih dulu (NFC))
});

// Tes: karakter kontrol dibuang, tab jadi empat spasi, CRLF satu baris baru
test("karakter kontrol dibuang, tab jadi empat spasi, CRLF satu baris baru", () => {
  assert.deepEqual(toWinAnsiLines("a\u0000b\u0007c\u001fd\u007fe\u0085x"), ["abcde", "x"]);
  assert.deepEqual(toWinAnsiLines("a\tb"), ["a    b"]);  // Cek: toWinAnsiLines("a\tb") berisi sama persis dengan ["a b"]
  assert.deepEqual(toWinAnsiLines("satu\r\ndua\rtiga\u2028empat"), ["satu", "dua", "tiga", "empat"]);
  assert.deepEqual(toWinAnsiLines("a\u00a0b\u200bc"), ["a bc"], "nbsp jadi spasi, lebar nol dibuang");  // Cek: toWinAnsiLines("a\u00a0b\u200bc") berisi sama persis dengan ["a bc"] (nbsp jadi spasi, lebar nol dibuang)
});

// Tes: masukan dipotong di 20.000 karakter
test("masukan dipotong di 20.000 karakter", () => {
  assert.equal(MAX_COVER_LETTER_CHARS, 20_000);  // Cek: MAX_COVER_LETTER_CHARS sama dengan 20_000
  assert.equal(toWinAnsiLines("a".repeat(30_000)).join("").length, 20_000);  // Cek: toWinAnsiLines("a".repeat(30_000)).join("").length sama dengan 20_000
  assert.equal(toWinAnsiLines("😀".repeat(25_000)).join("").length, 20_000);  // Cek: toWinAnsiLines("😀".repeat(25_000)).join("").length sama dengan 20_000
  assert.doesNotThrow(() => buildCoverLetterPdf("kata ".repeat(10_000)));
});

// Tes: lebar huruf memakai tabel AFM Helvetica
test("lebar huruf: tabel AFM Helvetica", () => {
  assert.equal(glyphWidth(32), 278);  // Cek: glyphWidth(32) sama dengan 278
  assert.equal(glyphWidth("W".charCodeAt(0)), 944);  // Cek: glyphWidth("W".charCodeAt(0)) sama dengan 944
  assert.equal(glyphWidth("i".charCodeAt(0)), 222);  // Cek: glyphWidth("i".charCodeAt(0)) sama dengan 222
  assert.equal(glyphWidth(233), 556); // é
  assert.equal(glyphWidth(133), 1000); // …
  assert.equal(glyphWidth(151), 1000); // —
  assert.equal(glyphWidth(255), 500);  // Cek: glyphWidth(255) sama dengan 500
  assert.equal(glyphWidth(500), 556, "kode di luar tabel memakai lebar aman");  // Cek: glyphWidth(500) sama dengan 556 (kode di luar tabel memakai lebar aman)
  assert.ok(Math.abs(textWidthPt("Hello") - 25.058) < 1e-9);  // Cek: Math.abs(textWidthPt("Hello") - 25.058) < 1e-9 bernilai benar
  // Catatan koreksi: assert di bawah hanya memeriksa bahwa semua angka 0-9 berlebar sama (Set berisi satu nilai). Perbandingan lebar huruf M dan i tidak diuji di sini.
  assert.equal(new Set([..."0123456789"].map((c) => glyphWidth(c.charCodeAt(0)))).size, 1);
});

// ───────────────────────────────────────────────────────────── tata letak

// Tes: tidak ada baris lebih lebar dari 451 pt; kata terlalu panjang dipecah
test("pemotongan baris: tidak ada baris lebih lebar dari 451 pt, kata terlalu panjang dipecah", () => {
  const long = [PARA.repeat(6), "x".repeat(300), "W".repeat(120), "M i W ".repeat(80)].join("\n\n");
  const maxPt = PDF_PAGE_WIDTH - 2 * PDF_MARGIN;
  const pages = layoutPages(long);  // Panggil layoutPages
  const lines = pages.flat();  // Panggil pages.flat
  assert.ok(lines.length > 10);  // Cek: lines.length > 10 bernilai benar
  for (const l of lines) assert.ok(textWidthPt(l) <= maxPt + 1e-9, `baris ${textWidthPt(l)} pt: ${l.slice(0, 30)}`);  // Ulangi untuk setiap data: cek: textWidthPt(l) <= maxPt + 1e-9 bernilai benar
  assert.ok(lines.filter((l) => /^x+$/.test(l)).length >= 3, "kata 300 huruf dipecah");  // Cek: lines.filter((l) => /^x+$/.test(l)).length >= 3 bernilai benar (kata 300 huruf dipecah)
  // Tidak ada kata yang hilang: semua huruf 'x' masih ada
  assert.equal(lines.join("").split("x").length - 1, 300);
});

// Tes: baris kosong dipertahankan sebagai pemisah paragraf (paling banyak dua berturut-turut)
test("baris kosong dipertahankan sebagai pemisah paragraf (paling banyak dua berturut-turut), tidak membuka halaman", () => {
  assert.deepEqual(layoutPages("A\n\nB"), [["A", "", "B"]]);  // Cek: layoutPages("A\n\nB") berisi sama persis dengan [["A", "", "B"]]
  assert.deepEqual(layoutPages("\n\n\nA\n\n\n\n\n\nB\n\n\n"), [["A", "", "", "B"]]);  // Cek: layoutPages("\n\n\nA\n\n\n\n\n\nB\n\n\n") berisi sama persis dengan [["A", "", "", "B"]]
  assert.deepEqual(layoutPages("  A  \n   \nB"), [["A", "", "B"]]);  // Cek: layoutPages(" A \n \nB") berisi sama persis dengan [["A", "", "B"]]
  // satu halaman penuh lalu baris kosong: halaman berikutnya tidak diawali baris kosong
  const full = Array.from({ length: LINES_PER_PAGE }, (_, i) => `baris ${i}`).join("\n");
  const pages = layoutPages(`${full}\n\nlanjut`);  // Panggil layoutPages
  assert.equal(pages.length, 2);  // Cek: pages.length sama dengan 2
  assert.deepEqual(pages[1], ["lanjut"]);  // Cek: pages[1] berisi sama persis dengan ["lanjut"]
});

// ───────────────────────────────────────────────────────────── dibaca ulang oleh alat lain

const hasPdftotext = spawnSync("pdftotext", ["-v"]).error === undefined;  // Cek apakah alat pdftotext terpasang

// Tes: pdftotext (bila ada) membaca ulang PDF yang dibuat
test("pdftotext (bila ada) membaca ulang PDF-nya", { skip: !hasPdftotext && "pdftotext tidak terpasang" }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "applify-pdftest-"));  // Panggil mkdtemp
  try {  // Blok try agar pembersihan di finally tetap jalan
    const file = path.join(dir, "t.pdf");  // Panggil path.join
    await writeFile(file, buildCoverLetterPdf(`Kepada Yth. Tim Rekrutmen\n\n${PARA}\n\nHormat saya, “Budi” (Uji)`, { title: "Cover Letter - Budi" }));  // Panggil writeFile
    const r = spawnSync("pdftotext", [file, "-"], { encoding: "utf8" });  // Panggil spawnSync
    assert.equal(r.status, 0, r.stderr);  // Cek: r.status sama dengan 0
    assert.equal(r.stderr, "", "tanpa peringatan sintaks");  // Cek: r.stderr sama dengan "" (tanpa peringatan sintaks)
    assert.match(r.stdout, /Kepada Yth\. Tim Rekrutmen/);  // Cek: r.stdout cocok dengan pola /Kepada Yth\. Tim Rekrutmen/
    assert.match(r.stdout, /Backend Engineer/);  // Cek: r.stdout cocok dengan pola /Backend Engineer/
    assert.match(r.stdout, /“Budi” \(Uji\)/);  // Cek: r.stdout cocok dengan pola /“Budi” \(Uji\)/
  } finally {  // finally: pembersihan tetap jalan walau tes gagal
    await rm(dir, { recursive: true, force: true });  // Panggil rm
  }
});

