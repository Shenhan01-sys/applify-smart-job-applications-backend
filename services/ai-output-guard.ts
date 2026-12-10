/**
 * ai-output-guard.ts: penjaga mutu keluaran model AI (CV, surat lamaran, laporan penilaian): pembersih, validator, pemeriksa dasar fakta, dan pemilih bahasa.
 *
 * PERAN FILE
 * Keluaran model AI tidak boleh langsung dipakai apa adanya. Pada analisis uji 100 pengguna sintetis (17 November 2026) ditemukan 23 dari 100 CV berisi rantai pikir model (`<think>` tanpa penutup), CV menambah angka persen, proyek, dan sertifikasi yang tidak ada di profil, 64 dari 100 surat berbahasa Inggris, dan 11 surat memuat huruf non-Latin di tengah kalimat. File ini menangani semuanya dengan kode biasa (regex dan aturan), tanpa memanggil model lagi. Alurnya tiga lapis: (1) PEMBERSIH membuang rantai pikir, pagar kode, kalimat pengantar, dan markdown; (2) VALIDATOR menolak keluaran yang cacat (kosong, bocor penalaran, huruf asing, placeholder, kurang seksi, terlalu pendek atau panjang); (3) PEMERIKSA DASAR FAKTA (`checkGrounding`) memberi PERINGATAN lunak untuk angka, proyek, sertifikasi, perusahaan, dan institusi yang tidak ada di profil. Fungsi `acceptCv`, `acceptCoverLetter`, dan `acceptEvaluation` menggabungkan ketiganya menjadi keputusan "terima atau tolak" untuk rantai model: penolakan membuat rantai mencoba model berikutnya.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: services/ai-pipeline.service.ts (rantai model: bersihkan, validasi, periksa fakta), services/extension-planner.ts dan services/json-output.ts (hanya `stripReasoning` dan `stripCodeFence`), services/approval-regenerate.service.ts (`sanitizeLetter`, `checkGrounding`).
 * - Edge Function (Deno, Supabase): supabase/functions/generate-application/index.ts (`stripReasoning`, `validateCoverLetter`, `selectLanguage`, `languageInstruction`, `formatWarningsText`, dan lain-lain) serta _shared/chat-chain.ts (`stripReasoning`).
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/ai-output-guard.ts   (sumber kebenaran)
 *   2. applify-smart-job-applications/supabase/functions/_shared/output-guard.ts   (nama berkas berbeda: output-guard.ts)
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Node di Railway) dan Edge Function (Deno di server Supabase) dideploy sebagai dua proyek terpisah dan tidak bisa saling mengimpor berkas dari folder lain. Karena itu berkas ditulis sebagai TypeScript murni tanpa import dan tanpa API Deno, Node, atau browser, supaya satu isi yang sama jalan di backend, di Edge Function, dan di `node --test`. Tes backend/tests/ai-output-guard.test.ts ('salinan penjaga untuk Edge Function ... identik dengan backend') membandingkan keduanya byte demi byte (dilewati bila repositori frontend tidak ada di samping backend). Tes perilaku lengkap ada di backend/tests/ai-output-guard.test.ts; applify-smart-job-applications/tests/outputGuard.test.ts menguji bagian yang dipakai Edge Function. Ubah di backend lalu salin.
 *
 * ANALOGI LARAVEL
 * Mirip kombinasi Sanitizer (membersihkan input) dan Validator (aturan lolos atau tolak) yang dijalankan pada KELUARAN model, bukan input pengguna; hasil `checkGrounding` mirip `$validator->warnings()` (peringatan yang tidak menggagalkan, ditampilkan agar pengguna memeriksa).
 *
 * DAFTAR ISI
 * - Tipe: OutputLanguage, ReasonCode, WarningKind, OutputWarning, ValidationResult, AcceptOutcome.
 * - Pembersih: stripReasoning, stripCodeFence, stripPreamble, stripMarkdownEmphasis, collapseBlankLines, sanitizeCv, sanitizeLetter.
 * - Deteksi cacat: looksLikeReasoning, findStrayScripts, PLACEHOLDER_RE, wordCount.
 * - Bahasa: detectLanguage, selectLanguage, languageName, languageInstruction, GROUNDING_RULES.
 * - Struktur CV: SECTION_PATTERNS, LOOSE_PATTERNS, headingKey, parseCvSections.
 * - Validator: validateCv, validateCoverLetter.
 * - Dasar fakta: ProfileLike, GroundingSource, buildGroundingSource, entityCandidates, extractMetricNumbers, checkGrounding, formatWarningsText.
 * - Penerimaan: acceptCv, acceptCoverLetter, acceptEvaluation.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa ada validator DAN peringatan fakta? Validator menolak keluaran yang cacat sehingga rantai mencoba model lain. Peringatan fakta tidak menolak: keluaran masih bisa dipakai, tetapi pengguna diminta memeriksa angka atau nama yang tidak ada di profilnya sebelum mengirim.
 * 2. Kenapa bahasa surat yang salah hanya "peringatan lunak"? `language_mismatch` tidak membuat surat tidak berguna. `acceptCoverLetter` menolaknya dengan `fallbackText`: teks itu boleh dipakai bila tidak ada model lain yang menghasilkan keluaran lebih baik.
 * 3. Bagaimana bahasa dideteksi tanpa pustaka? Dengan menghitung rasio kata henti (stopword) bahasa Indonesia dan Inggris dari daftar kecil di kode (ID_WORDS dan EN_WORDS). Bahasa dipilih bila rasionya minimal dua kali rasio bahasa lain dan minimal 0,06.
 * 4. Kenapa angka tahun, nomor telepon, dan nomor versi tidak dihitung sebagai angka metrik? Itu bukan capaian ("React 18", "ISO 27001", "2024"); `extractMetricNumbers` membuangnya agar peringatan tidak banjir palsu.
 * 5. Apa risiko memakai daftar nama perusahaan terkenal (KNOWN_EMPLOYERS)? Daftar itu bukan daftar hitam mutlak: nama hanya dihitung bila muncul dalam klaim kerja ("pengalaman di Google"), dan tetap lolos bila ada di profil atau konteks lowongan.
 */

// Penjaga mutu keluaran LLM (CV dan surat lamaran): pembersih, validator, pemeriksa dasar fakta, dan pemilih bahasa.
//
// Berkas ini TypeScript murni tanpa import dan tanpa API Deno, Node, atau browser, supaya satu isi yang sama
// dipakai backend (services/ai-pipeline.service.ts), Edge Function generate-application (salinan identik di
// supabase/functions/_shared/output-guard.ts), dan tes node:test. Tes backend memeriksa kedua salinan tetap sama.
//
// Latar belakang (analisis UAT 100 pengguna sintetis, 2026-11-17):
//   - 23 dari 100 CV berisi rantai pikir model (`<think>` tanpa penutup) dan pipeline mencatatnya berhasil.
//   - CV menambah angka persen, proyek, dan sertifikasi yang tidak ada di profil.
//   - 64 dari 100 surat lamaran berbahasa Inggris karena prompt tidak mengatur bahasa.
//   - 11 surat memuat huruf non-Latin yang menyusup di tengah kalimat.

/**
 * OutputLanguage: bahasa keluaran yang didukung: 'id' (Indonesia) atau 'en' (Inggris). Tipe gabungan literal.
 */
export type OutputLanguage = 'id' | 'en'

/**
 * ReasonCode: alasan sebuah keluaran DITOLAK validator (tipe gabungan literal). empty = kosong; reasoning_leak = bocor penalaran model; stray_script = huruf non-Latin menyusup; placeholder = masih ada isian templat seperti [Your Name]; missing_sections = seksi CV wajib hilang; too_short dan too_long = panjang di luar batas; not_a_letter = bukan badan surat (JSON, judul markdown, atau terlalu sedikit kalimat).
 */
export type ReasonCode =
  | 'empty' // keluaran kosong
  | 'reasoning_leak' // penalaran model bocor ke hasil (mis. tag think)
  | 'stray_script' // huruf non-Latin menyusup (mis. aksara Mandarin) padahal bahasanya Indonesia atau Inggris
  | 'placeholder' // masih ada isian templat seperti [Your Name]
  | 'missing_sections' // seksi wajib CV hilang
  | 'too_short' // terlalu pendek
  | 'too_long' // terlalu panjang
  | 'not_a_letter' // bukan badan surat (JSON, judul markdown, atau terlalu sedikit kalimat)

/**
 * WarningKind: jenis peringatan lunak (tipe gabungan literal): angka persen, angka biasa, proyek, sertifikasi, perusahaan, institusi, atau entitas yang tidak ada di profil, serta bahasa yang tidak sesuai permintaan (language_mismatch).
 */
export type WarningKind =
  | 'unsupported_percentage' // angka persen yang tidak ada di profil
  | 'unsupported_number' // angka lain (mis. jumlah proyek) yang tidak ada di profil
  | 'unsupported_project' // nama proyek yang tidak ada di profil
  | 'unsupported_certification' // sertifikasi yang tidak ada di profil
  | 'unsupported_employer' // perusahaan tempat bekerja yang tidak ada di profil
  | 'unsupported_institution' // institusi pendidikan yang tidak ada di profil
  | 'unsupported_entity' // entitas lain yang tidak dikenal profil
  | 'language_mismatch' // bahasa keluaran tidak sesuai permintaan

/**
 * OutputWarning: satu peringatan lunak untuk ditampilkan ke pengguna. Keluaran tetap bisa dipakai, tetapi pengguna harus memeriksanya sebelum mengirim.
 *
 *   - kind: jenis peringatan.
 *   - values: nilai yang ditandai (maksimal 12, tanpa duplikat).
 *   - count: jumlah nilai berbeda yang ditandai (bisa lebih besar dari values.length).
 *   - message: kalimat siap tampil (Bahasa Indonesia).
 */
/** Peringatan lunak: keluaran tetap bisa dipakai, tetapi pengguna harus memeriksanya sebelum mengirim. */
export interface OutputWarning {
  // Jenis peringatan (salah satu nilai `WarningKind`).
  kind: WarningKind
  /** Nilai yang ditandai (maksimal 12, tanpa duplikat). */
  values: string[]
  /** Jumlah nilai berbeda yang ditandai (bisa lebih besar dari values.length). */
  count: number
  /** Kalimat siap tampil di antarmuka (Bahasa Indonesia). */
  message: string
}

/**
 * ValidationResult: hasil validasi. `valid` = lolos; `reasons` = daftar ReasonCode bila ditolak; `details` = penjelasan tiap alasan; `warnings` = peringatan lunak (mis. bahasa); `wordCount` = jumlah kata.
 */
export interface ValidationResult {
  // `true` bila keluaran lolos semua pemeriksaan keras.
  valid: boolean
  // Daftar kode alasan penolakan (kosong bila lolos).
  reasons: ReasonCode[]
  // Keterangan manusiawi per alasan, untuk log dan debugging.
  details: string[]
  // Peringatan lunak (tidak menggagalkan, hanya ditandai ke pengguna).
  warnings: OutputWarning[]
  // Jumlah kata keluaran yang diperiksa.
  wordCount: number
}

/**
 * AcceptOutcome: hasil keputusan terima/tolak untuk rantai model. Union berpenanda (discriminated union) pada kolom `ok`: bila `ok: true` ada teks bersih, peringatan, dan daftar perbaikan yang dilakukan; bila `ok: false` ada daftar alasan dan, untuk kegagalan lunak, `fallbackText` (teks yang masih boleh dipakai bila tidak ada model lain yang lebih baik).
 */
export type AcceptOutcome =
  // Cabang sukses: teks bersih yang boleh dipakai, peringatan lunak, dan daftar perbaikan otomatis yang sudah dilakukan.
  | { ok: true; text: string; warnings: OutputWarning[]; repaired: string[] }
  // fallbackText ada bila kegagalan hanya "lunak" (misalnya bahasa tidak sesuai): teks itu boleh dipakai
  // bila tidak ada model lain yang menghasilkan keluaran lebih baik.
  // Cabang gagal: daftar alasan (string) dan, opsional (`?`), `fallbackText`.
  | { ok: false; reasons: string[]; fallbackText?: string }

// ───────────────────────────────────────────────────────────── pembersih

/**
 * REASONING_TAGS: daftar nama tag rantai pikir (think, thinking, thought, reasoning, scratchpad) sebagai potongan pola regex.
 *
 * Tiga regex dibangun darinya: BLOCK_RE = blok lengkap `<think ...> ... </think>` (`<(tag)\b[^>]*>` pembuka dengan atribut opsional, `[\s\S]*?` isi apa pun termasuk baris baru dengan pencocokan sesedikit mungkin, `</\1\s*>` penutup dengan nama tag yang SAMA lewat backreference `\1`); CLOSE_RE = tag penutup saja; OPEN_RE = tag pembuka saja. Flag `g` = semua kemunculan, `i` = abaikan huruf besar kecil.
 */
const REASONING_TAGS = 'think|thinking|thought|reasoning|scratchpad'
// Regex blok penuh: `<tag ...> isi </tag>` untuk tag penalaran. `\1` merujuk ke nama tag yang sama dengan pembuka, `[\s\S]*?` berarti isi apa saja (termasuk baris baru) secara non-serakah. Flag `g` = semua kemunculan, `i` = huruf besar kecil tidak dibedakan.
const BLOCK_RE = new RegExp(`<(${REASONING_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'gi')
// Regex tag penutup saja: `</tag>`; dipakai untuk membuang tag penutup yatim.
const CLOSE_RE = new RegExp(`</(?:${REASONING_TAGS})\\s*>`, 'gi')
// Regex tag pembuka saja: `<tag ...>`; dipakai untuk memotong tag pembuka tanpa penutup.
const OPEN_RE = new RegExp(`<(?:${REASONING_TAGS})\\b[^>]*>`, 'i')

/**
 * stripReasoning: membuang rantai pikir model dari keluaran.
 *
 * Parameter: `raw` keluaran mentah model. Nilai kembali: `{ text, removed }`: teks bersih dan apakah ada yang dibuang.
 *
 * Langkah kerja:
 *   1. Seragamkan akhir baris (`\r\n` menjadi `\n`) dan `trim()`.
 *   2. Format kanal gpt-oss `<|channel|>final<|message|>...`: ambil hanya bagian sesudah penanda "final".
 *   3. Hapus blok `<think>...</think>` lengkap, sampai 5 putaran (untuk blok bersarang).
 *   4. Bila masih ada tag penutup yatim (model lupa membuka tag), buang semua teks sampai tag penutup terakhir.
 *   5. Bila ada tag pembuka tanpa penutup (keluaran terpotong di tengah penalaran), buang dari tag itu sampai akhir: tidak ada jawaban yang tersisa.
 *   6. Hapus penanda khusus gaya `<|...|>`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: tanpa langkah 5, CV yang terpotong di tengah `<think>` tetap membawa penalaran ke hasil dan dianggap berhasil (itulah 23 dari 100 CV pada analisis 17 November 2026).
 */
/**
 * Buang rantai pikir yang dibungkus tag: blok `<think>...</think>`, awalan `<think>` tanpa penutup (keluaran
 * terpotong di tengah penalaran, jadi tidak ada jawaban yang tersisa), dan teks sebelum `</think>` yatim
 * (model lupa membuka tag). Format kanal gpt-oss (`<|channel|>final<|message|>`) juga ditangani.
 */
export function stripReasoning(raw: string): { text: string; removed: boolean } {
  // Normalkan masukan: ubah ke string (null atau undefined menjadi kosong), samakan akhir baris CRLF atau CR menjadi LF, lalu `trim()`.
  const original = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  // `s` = salinan kerja yang akan dikikis bertahap; `original` disimpan untuk dibandingkan di akhir.
  let s = original

  // Regex: `<\|channel\|>` penanda kanal, `\s*final\s*` kata final, `<\|message\|>` penanda pesan, `([\s\S]*)$` = semua sisa teks sampai akhir (grup 1). Hasilnya hanya jawaban akhir tanpa kanal analisis.
  // Cari format kanal model (`<|channel|> final <|message|> isi`); grup 1 menangkap isi jawaban akhir sampai ujung teks.
  const final = s.match(/<\|channel\|>\s*final\s*<\|message\|>([\s\S]*)$/i)
  // Kalau ada, buang semua yang di depan dan pakai isi jawaban akhir saja.
  if (final) s = final[1]

  // Ulangi paling banyak 5 kali sampai tidak ada perubahan lagi (`break`), karena satu putaran `replace` tidak selalu cukup untuk blok bersarang.
  for (let i = 0; i < 5; i++) {
    // Hapus semua blok tag penalaran lengkap.
    const next = s.replace(BLOCK_RE, '')
    // Tidak ada yang berubah: tidak ada blok bersarang lagi, hentikan pengulangan.
    if (next === s) break
    // Pakai hasil dan ulangi (blok bersarang baru terlihat setelah blok luar dibuang).
    s = next
  }
  // Semua tag penutup yang tersisa (yatim). Bila ada, teks sebelum yang TERAKHIR dibuang: model menulis penalaran tanpa tag pembuka, lalu `</think>`, lalu jawaban.
  // Kumpulkan semua tag penutup yang tersisa (`matchAll` mengembalikan seluruh kecocokan; `[...]` mengubahnya jadi larik).
  const closes = [...s.matchAll(CLOSE_RE)]
  // Kalau ada tag penutup yatim (pembukanya hilang)...
  if (closes.length > 0) {
    // ...ambil yang terakhir,
    const last = closes[closes.length - 1]
    // ...dan buang semua teks sampai sesudah tag itu, karena yang sebelum tag adalah penalaran.
    s = s.slice((last.index ?? 0) + last[0].length)
  }
  // Tag pembuka tanpa penutup: potong dari posisinya (`open.index`) sampai akhir.
  const open = OPEN_RE.exec(s)
  // Kalau ada tag pembuka tanpa penutup, potong teks mulai dari tag itu (model terpotong di tengah penalaran).
  if (open) s = s.slice(0, open.index)
  // Regex: `<\|` lalu karakter apa pun selain `|`, `>`, dan baris baru, lalu `\|>`: penanda khusus seperti `<|im_end|>` dihapus.
  // Hapus token khusus `<|...|>` yang bocor lalu `trim()`.
  s = s.replace(/<\|[^|>\n]*\|>/g, '').trim()

  // Kembalikan teks bersih dan penanda `removed` (benar bila teks berubah dibanding aslinya).
  return { text: s, removed: s !== original }
}

/**
 * stripCodeFence: membuang pagar kode markdown (tiga backtick) yang dipasang sebagian model di sekitar SELURUH jawaban: baris pembuka "```teks" di awal (`^```[a-z]*\n?`) dan "```" di akhir (`\n?```$`), lalu `trim()`.
 */
/** Buang pagar kode ``` yang dipasang sebagian model di sekitar seluruh jawaban. */
export function stripCodeFence(s: string): string {
  // Dua `replace`: buang pagar pembuka (tiga backtick plus nama bahasa dan baris baru) di awal, lalu pagar penutup di akhir; `trim()` menutup.
  return s.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim()
}

/**
 * PREAMBLE_COLON_RE dan PREAMBLE_SHORT_RE: pengenal kalimat pengantar model. COLON: baris yang diawali kata pembuka (sure, certainly, here is, below is, berikut, tentu, baik, ...) dan berakhir dengan titik dua ("Here is the CV:"). SHORT: awalan singkat seperti "Sure, ..." atau "Tentu, ..." dengan sisa baris paling banyak 80 karakter. Keduanya tidak membedakan huruf besar kecil (flag `i`).
 */
const PREAMBLE_COLON_RE = /^(?:sure|certainly|of course|okay|ok|here(?:'s| is| are)|below is|berikut(?: ini)?|tentu|baik)\b[^\n]*:\s*$/i
// Pembuka pendek: kata sapaan diikuti koma, seru, atau titik lalu kalimat pendek (maksimal 80 karakter) dalam satu baris.
const PREAMBLE_SHORT_RE = /^(?:sure|certainly|of course|okay|ok|tentu|baik)[,!.]\s[^\n]{0,80}$/i

/**
 * stripPreamble: membuang kalimat pengantar model di awal ("Here is the CV:") dan garis pemisah markdown (`---`, `***`, `___`).
 *
 * Langkah kerja: sampai 3 kali: buang baris kosong di depan; bila baris pertama cocok pengantar atau garis pemisah, buang baris itu; bila tidak, berhenti. Sisanya digabung kembali dan `trim()`.
 *
 * Kalau diubah: batas 3 putaran melindungi dari menghapus isi sebenarnya; menaikkannya berisiko memotong baris judul CV yang kebetulan mirip pengantar.
 */
/** Buang kalimat pengantar model di awal ("Here is the CV:") dan garis pemisah markdown. */
export function stripPreamble(s: string): string {
  // Pecah teks menjadi baris.
  let lines = s.split('\n')
  // Maksimal tiga putaran, karena pembuka bisa berlapis (sapaan, lalu garis pemisah).
  for (let i = 0; i < 3; i++) {
    // Buang baris kosong di depan.
    while (lines.length > 0 && lines[0].trim() === '') lines.shift()
    // Baris pertama yang berisi (dipangkas); `?? ''` bila daftar kosong.
    const first = (lines[0] ?? '').trim()
    // Kalau baris ini kalimat pengantar (berakhir titik dua), pengantar pendek, atau garis pemisah (`---`, `***`, `___`)...
    if (PREAMBLE_COLON_RE.test(first) || PREAMBLE_SHORT_RE.test(first) || /^(?:-{3,}|\*{3,}|_{3,})$/.test(first)) {
      // ...buang baris pertama dan ulangi.
      lines = lines.slice(1)
    } else break // Bukan pengantar: berhenti.
  }
  // Gabungkan baris sisa dan pangkas.
  return lines.join('\n').trim()
}

/**
 * stripMarkdownEmphasis: mengubah markdown menjadi teks polos untuk CV: `**tebal**` dan `__tebal__` menjadi isinya, tanda judul `#` di awal baris dibuang (flag `m` = `^` berlaku per baris), dan bullet `*` atau `•` menjadi `- `. Pola `[^*\n]+` = karakter apa pun selain bintang dan baris baru.
 */
/** CV diminta teks polos: buang penanda tebal markdown, tanda judul `#`, dan ubah bullet `*` menjadi `-`. */
export function stripMarkdownEmphasis(s: string): string {
  // Mulai dari teks `s` dan rantai `replace` berikut.
  return s
    // `**tebal**` menjadi `tebal` (tanda bintang ganda dibuang, isi dipertahankan lewat `$1`).
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    // `__tebal__` menjadi `tebal`.
    .replace(/__([^_\n]+)__/g, '$1')
    // Awalan judul markdown (`#` sampai `######` di awal baris, `m` = per baris) dibuang.
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    // Butir daftar `*` atau titik bulat `•` diganti `- ` agar seragam.
    .replace(/^(\s*)[*•]\s+/gm, '$1- ')
}

/**
 * collapseBlankLines: merapikan spasi: spasi/tab di akhir tiap baris dibuang, tiga baris kosong atau lebih menjadi satu baris kosong, lalu `trim()`.
 */
// Buang spasi di ujung tiap baris, ubah tiga baris kosong atau lebih menjadi satu baris kosong, dan `trim()`.
const collapseBlankLines = (s: string) => s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()

/**
 * Sanitized: hasil pembersihan: `text` bersih dan `repaired` = daftar tindakan perbaikan yang dilakukan (reasoning_removed, code_fence_removed, preamble_removed, markdown_removed).
 */
export interface Sanitized {
  // Teks hasil pembersihan.
  text: string
  /** Tindakan perbaikan yang dilakukan: reasoning_removed, code_fence_removed, preamble_removed, markdown_removed. */
  // Daftar tindakan perbaikan yang dilakukan (mis. `reasoning_removed`), untuk log.
  repaired: string[]
}

/**
 * sanitizeCv: membersihkan keluaran CV dari model.
 *
 * Urutan: stripReasoning, stripCodeFence, stripPreamble, stripMarkdownEmphasis, lalu collapseBlankLines. Tiap langkah yang benar-benar mengubah teks dicatat di `repaired`. Nilai kembali: `{ text, repaired }`.
 *
 * Kalau diubah: perbedaan dengan `sanitizeLetter`: CV diminta berupa teks polos (judul dan bullet markdown dibuang); surat hanya membuang penebalan.
 */
export function sanitizeCv(raw: string): Sanitized {
  // Daftar tindakan perbaikan, awalnya kosong.
  const repaired: string[] = []
  // Langkah 1: buang penalaran model.
  const r = stripReasoning(raw)
  // Kalau ada yang dibuang, catat `reasoning_removed`.
  if (r.removed) repaired.push('reasoning_removed')
  // Teks kerja.
  let s = r.text
  // Langkah 2: buang pagar kode.
  const fenced = stripCodeFence(s)
  // Kalau berubah, catat `code_fence_removed` dan pakai hasilnya.
  if (fenced !== s) { repaired.push('code_fence_removed'); s = fenced }
  // Langkah 3: buang kalimat pengantar.
  const unpreamble = stripPreamble(s)
  // Kalau berubah, catat `preamble_removed` dan pakai hasilnya.
  if (unpreamble !== s) { repaired.push('preamble_removed'); s = unpreamble }
  // Langkah 4: buang markdown tebal, judul, dan butir bintang (CV diminta teks polos).
  const plain = stripMarkdownEmphasis(s)
  // Kalau berubah, catat `markdown_removed` dan pakai hasilnya.
  if (plain !== s) { repaired.push('markdown_removed'); s = plain }
  // Rapikan baris kosong lalu kembalikan teks dan daftar perbaikan.
  return { text: collapseBlankLines(s), repaired }
}

/**
 * sanitizeLetter: membersihkan keluaran surat lamaran. Sama seperti `sanitizeCv`, tetapi hanya membuang penebalan `**` dan `__`, tidak menyentuh judul atau bullet (validator surat justru menolak judul markdown sebagai `not_a_letter`).
 */
export function sanitizeLetter(raw: string): Sanitized {
  // Daftar tindakan perbaikan, awalnya kosong.
  const repaired: string[] = []
  // Langkah 1: buang penalaran model.
  const r = stripReasoning(raw)
  // Kalau ada yang dibuang, catat `reasoning_removed`.
  if (r.removed) repaired.push('reasoning_removed')
  // Teks kerja.
  let s = r.text
  // Langkah 2: buang pagar kode.
  const fenced = stripCodeFence(s)
  // Kalau berubah, catat `code_fence_removed` dan pakai hasilnya.
  if (fenced !== s) { repaired.push('code_fence_removed'); s = fenced }
  // Langkah 3: buang kalimat pengantar.
  const unpreamble = stripPreamble(s)
  // Kalau berubah, catat `preamble_removed` dan pakai hasilnya.
  if (unpreamble !== s) { repaired.push('preamble_removed'); s = unpreamble }
  // Langkah 4 untuk surat: hanya buang penanda tebal `**x**` dan `__x__`; judul markdown dan butir tidak diubah (beda dengan CV).
  const plain = s.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
  // Kalau berubah, catat `markdown_removed` dan pakai hasilnya.
  if (plain !== s) { repaired.push('markdown_removed'); s = plain }
  // Rapikan baris kosong lalu kembalikan teks dan daftar perbaikan.
  return { text: collapseBlankLines(s), repaired }
}

// ───────────────────────────────────────────────────────────── deteksi cacat teks

/**
 * looksLikeReasoning: mendeteksi penalaran model yang bocor TANPA tag.
 *
 * Benar bila: (1) ada tag `<think>` dan sejenisnya; (2) 400 karakter pertama diawali frasa khas rantai pikir ("Thinking Process", "Let me think", "Okay, let's", "The user wants", "We need to", ...); (3) 400 karakter pertama memuat label "Thinking process:" atau "Reasoning:"; atau (4) teks memuat sedikitnya tiga kata ragu khas ("Wait,", "Let me re-check", "Hold on", "Hmm,").
 *
 * Kalau diubah: ambang 3 kata ragu menyeimbangkan peluang salah tangkap; surat asli jarang mengandung "Wait," tiga kali.
 */
/**
 * Teks penalaran yang bocor tanpa tag: dibuka dengan "Thinking Process:" atau "Okay, let's ...", atau penuh
 * kata ragu khas rantai pikir ("Wait,", "Let me re-check").
 */
export function looksLikeReasoning(text: string): boolean {
  // Cek 1: ada tag penalaran (think, thinking, thought, reasoning, scratchpad) di mana saja: pasti penalaran.
  if (/<\/?(?:think|thinking|thought|reasoning|scratchpad)\b/i.test(text)) return true
  // Ambil 400 karakter pertama saja; kalimat pembuka penalaran biasanya di awal.
  const head = text.slice(0, 400)
  // Cek 2: awal teks berupa kalimat khas penalaran ("thinking process", "let me think", "okay, so", "the user wants", "we need to", dan sejenisnya).
  if (/^\s*(?:thinking process|thought process|thinking\.\.\.|let me think|let me (?:analy[sz]e|break|start|check)|okay,? (?:so|let'?s|i need|the user)|alright,? (?:so|let'?s)|the user (?:wants|is asking|asked|has provided)|we need to|i need to (?:create|write|generate|analy[sz]e|produce))\b/i.test(head)) return true
  // Cek 3: ada baris berjudul "Thinking process:" atau "Reasoning:" di bagian awal.
  if (/(?:^|\n)\s*(?:thinking process|thought process|reasoning)\s*:/i.test(head)) return true
  // `match` dengan flag `g` mengembalikan SEMUA kecocokan atau null; `hesitations?.length ?? 0` aman terhadap null (dihitung 0).
  const hesitations = text.match(/\b(?:wait,|let me re-?(?:check|read|think|evaluate)|hold on|hmm+,)/gi)
  // Cek 4: bila ada tiga keraguan atau lebih ("wait,", "let me re-check", "hold on", "hmm,"), anggap penalaran. `?.length ?? 0` aman bila tidak ada kecocokan (`match` mengembalikan null).
  return (hesitations?.length ?? 0) >= 3
}

/**
 * isLatinLike: apakah satu karakter berasal dari aksara Latin, Common (angka, tanda baca, simbol), atau Inherited (tanda gabungan). `\p{Script=...}` adalah properti Unicode; flag `u` wajib.
 */
// Satu karakter dianggap "mirip Latin" bila skripnya Latin, Common (angka, tanda baca, simbol), atau Inherited (tanda gabung). Flag `u` perlu untuk `\p{Script=...}`.
const isLatinLike = (ch: string) => /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(ch)

/**
 * findStrayScripts: mencari huruf non-Latin (Arab, Cina, Cyrillic, dan seterusnya) yang menyusup di teks Latin.
 *
 * Parameter: `text` teks yang diperiksa; `allowedContext` teks yang memang boleh memuatnya (nama kandidat atau perusahaan); huruf yang ada di sana tidak ditandai. Nilai kembali: daftar huruf unik (maksimal 20) yang ditandai.
 *
 * Langkah kerja: kumpulkan huruf yang diizinkan ke Set; untuk tiap karakter teks, lewati yang bukan huruf (`\p{L}`), yang Latin-like, atau yang diizinkan; sisanya dicatat.
 *
 * Kalau diubah: menaikkan batas 20 tidak mengubah keputusan (cukup satu huruf asing untuk menolak), hanya panjang pesan.
 */
/**
 * Huruf non-Latin (Arab, Cina, Cyrillic, dst.) yang menyusup di teks Latin. `allowedContext` memuat teks yang
 * memang boleh memuatnya (misalnya nama kandidat atau perusahaan); huruf yang ada di sana tidak ditandai.
 */
export function findStrayScripts(text: string, allowedContext = ''): string[] {
  // Himpunan karakter yang diizinkan karena muncul di profil (misalnya nama berhuruf non-Latin).
  const allowed = new Set<string>()
  // Masukkan setiap karakter konteks yang diizinkan.
  for (const ch of allowedContext) allowed.add(ch)
  // Himpunan karakter asing yang ditemukan.
  const found = new Set<string>()
  // Telusuri tiap karakter teks.
  for (const ch of text) {
    // Lewati karakter yang bukan huruf, yang mirip Latin, atau yang diizinkan; sisanya aksara asing.
    if (!/\p{L}/u.test(ch) || isLatinLike(ch) || allowed.has(ch)) continue
    // Catat karakter asing (Set membuang duplikat).
    found.add(ch)
    // Berhenti bila sudah 20 karakter berbeda, cukup untuk keputusan dan log.
    if (found.size >= 20) break
  }
  // Ubah himpunan karakter asing menjadi larik biasa untuk dikembalikan.
  return [...found]
}

/**
 * PLACEHOLDER_RE: pengenal isian templat yang belum diisi: kurung siku berisi kata kunci (your, name, company, insert, tanggal, date, position, phone, email, ...) diikuti hingga 60 karakter ("[Your Name]", "[Company Name]"), atau tanda kurung kurawal ganda `{{...}}`. Tidak membedakan huruf besar kecil.
 */
const PLACEHOLDER_RE =
  // Pola templat belum terisi: teks dalam kurung siku yang diawali kata seperti your, nama, name, company, perusahaan, insert, tanggal, date, position, phone, email, address (maksimal 60 karakter di dalam kurung), atau tanda `{{...}}`. Contoh: "[Your Name]" atau "{{company}}". Flag `i` = huruf besar kecil tidak dibedakan.
  /\[(?:your|nama|name|full name|company|perusahaan|insert|tanggal|date|hiring|position|job|phone|email|location|linkedin|degree|institution|field|graduation|project|start|action|previous|earlier|certification|alamat|address)\b[^\]]{0,60}\]|\{\{[^}]*\}\}/i

/**
 * wordCount: jumlah kata: pecah per spasi putih, hitung potongan yang memuat minimal satu huruf atau angka (`\p{L}`, `\p{N}`). Tanda baca yang berdiri sendiri tidak dihitung.
 */
export const wordCount = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length

// ───────────────────────────────────────────────────────────── bahasa

/**
 * ID_WORDS dan EN_WORDS: himpunan (Set) kata henti (stopword) bahasa Indonesia dan Inggris yang dipakai `detectLanguage`. Daftar ditulis sebagai satu teks panjang lalu dipecah per spasi (`split(/\s+/)`) agar ringkas.
 */
const ID_WORDS = new Set(
  // Daftar kata henti (stop word) bahasa Indonesia yang sering muncul, dipisah spasi di dalam satu string lalu dipecah (`split(/\s+/)`) menjadi `Set`; dipakai menghitung rasio kata Indonesia.
  `yang dan di ke dari untuk dengan pada dalam ini itu saya kami akan dapat telah sebagai oleh juga atau tidak agar
serta bagi adalah sangat lebih antara melalui hingga karena sehingga secara kepada tahun sebuah bahwa anda kita mereka
tersebut terhadap memiliki berpengalaman perusahaan lowongan posisi kami mencari kandidat`.split(/\s+/),
)
// `EN_WORDS`: himpunan kata henti bahasa Inggris, dipakai menghitung rasio kata Inggris.
const EN_WORDS = new Set(
  // Isi daftar: kata Inggris umum (the, and, of, to, in, for, with, ...) dipisah spasi, lalu dipecah dengan `split(/\s+/)` menjadi larik untuk `Set`.
  `the and of to in for with on as is are was were be by that this at from or an it its my our their have has had will
can which who your you i we they more also been into through across while looking join team experience`.split(/\s+/),
)

/**
 * detectLanguage: mendeteksi bahasa teks dari rasio kata henti.
 *
 * Nilai kembali: `{ lang, idRatio, enRatio, tokens }`. `lang` = 'id', 'en', atau 'unknown'.
 *
 * Langkah kerja: (1) pecah teks menjadi kata (`\p{L}+`, huruf kecil); (2) hitung rasio kata henti Indonesia dan Inggris terhadap jumlah kata (pembagi minimal 1); (3) 'id' bila rasio Indonesia >= 2 x rasio Inggris dan >= 0,06; 'en' bila sebaliknya; selain itu 'unknown'.
 *
 * Kalau diubah: ambang 0,06 dan faktor 2 menentukan seberapa yakin sebuah teks dianggap satu bahasa; teks pendek atau campuran jadi 'unknown' dan tidak memicu peringatan bahasa.
 */
export function detectLanguage(text: string): { lang: OutputLanguage | 'unknown'; idRatio: number; enRatio: number; tokens: number } {
  // Regex `\p{L}+` dengan flag `gu`: semua deretan huruf (kata). `?? []` memakai larik kosong bila tidak ada kecocokan.
  const tokens = (text.toLowerCase().match(/\p{L}+/gu) ?? [])
  // `|| 1` mencegah pembagian dengan nol bila teks tidak punya kata.
  const n = tokens.length || 1
  // Rasio kata Indonesia = jumlah token yang ada di `ID_WORDS` dibagi total token `n`.
  const idRatio = tokens.filter((w) => ID_WORDS.has(w)).length / n
  // Rasio kata Inggris dihitung dengan cara yang sama terhadap `EN_WORDS`.
  const enRatio = tokens.filter((w) => EN_WORDS.has(w)).length / n
  // Bahasa terdeteksi, awalnya `unknown`.
  let lang: OutputLanguage | 'unknown' = 'unknown'
  // Indonesia bila rasionya minimal dua kali rasio Inggris dan minimal 6 persen token.
  if (idRatio >= 2 * enRatio && idRatio >= 0.06) lang = 'id'
  // Inggris bila rasionya minimal dua kali rasio Indonesia dan minimal 6 persen token; kalau tidak, tetap `unknown`.
  else if (enRatio >= 2 * idRatio && enRatio >= 0.06) lang = 'en'
  // Kembalikan bahasa, kedua rasio, dan jumlah token.
  return { lang, idRatio, enRatio, tokens: tokens.length }
}

/**
 * normalizeLanguageName: mengubah permintaan bahasa bentuk apa pun ("id", "indonesia", "bahasa indonesia", "en-US", "english", "inggris") menjadi 'id' atau 'en'; selain itu 'auto' (pilih otomatis dari teks lowongan).
 */
const normalizeLanguageName = (v: unknown): OutputLanguage | 'auto' => {
  // Samakan nilai permintaan: ubah ke string huruf kecil tanpa spasi tepi (null menjadi kosong).
  const s = String(v ?? '').trim().toLowerCase()
  // Nama atau kode yang berarti Indonesia (`id`, `indonesia`, `bahasa`, dan sebagainya) menghasilkan `'id'`.
  if (['id', 'id-id', 'ind', 'indonesia', 'indonesian', 'bahasa', 'bahasa indonesia'].includes(s)) return 'id'
  // Nama atau kode yang berarti Inggris (`en`, `english`, `inggris`, dan sebagainya) menghasilkan `'en'`.
  if (['en', 'en-us', 'en-gb', 'eng', 'english', 'inggris', 'bahasa inggris'].includes(s)) return 'en'
  // Selain itu `'auto'`: biarkan deteksi dari teks lowongan yang memutuskan.
  return 'auto'
}

/**
 * Pilih bahasa keluaran. Permintaan eksplisit ('id' atau 'en') menang. Selain itu bawaan Bahasa Indonesia;
 * Inggris hanya bila teks lowongan jelas berbahasa Inggris (rasio kata henti Inggris minimal 0,10 dan minimal
 * 1,5 kali rasio Indonesia, dengan sedikitnya 8 kata).
 */
/**
 * Hanya bagian awal deskripsi yang dipakai memilih bahasa, agar boilerplate panjang tidak membalik hasil.
 * Bagian itu juga dibersihkan dari baris instruksi dan tag JSON, yang sering dipakai teks iklan untuk meniru
 * bahasa Inggris tanpa makna lowongan.
 */
// Batas panjang contoh teks untuk deteksi bahasa lowongan: 1200 karakter pertama saja. Catatan: dua komentar lama di atas baris ini tertukar tempat. Komentar pertama ("Pilih bahasa keluaran ...") sebenarnya menjelaskan `selectLanguage` di bawah; komentar kedua ("Hanya bagian awal deskripsi ...") menjelaskan konstanta ini dan `languageSample`.
const LANGUAGE_SAMPLE_CHARS = 1200

/**
 * languageSample: potongan teks lowongan untuk deteksi bahasa.
 *
 * Langkah kerja: buang tag HTML/JSON (`<...>`), pecah per baris, buang baris yang diawali kata instruksi (ignore, abaikan, instruction, system, prompt, you are, write, jangan, ...) yang sering dipakai teks iklan untuk meniru bahasa Inggris tanpa makna lowongan, gabungkan dengan spasi, ambil 1200 karakter pertama. Tujuannya: boilerplate panjang atau baris yang menyelipkan perintah tidak membalik hasil.
 */
const languageSample = (text: string) => text
  // Buang semua tag HTML atau JSON yang tampak seperti tag (`<...>`) dengan spasi.
  .replace(/<[^>]*>/g, ' ')
  // Pecah menjadi baris.
  .split('\n')
  // Buang baris yang tampak seperti instruksi ("ignore", "instruction", "system", "prompt", "you are", "write", dan sejenisnya), karena iklan lowongan kadang menyelipkan teks itu untuk meniru bahasa tertentu.
  .filter((l) => !/^\s*(?:ignore|abaikan|instruction|instruksi|system|prompt|you are|write|jangan|jawab|ubah)\b/i.test(l.trim()))
  // Gabungkan lagi dengan spasi.
  .join(' ')
  // Ambil hanya 1200 karakter pertama (`LANGUAGE_SAMPLE_CHARS`).
  .slice(0, LANGUAGE_SAMPLE_CHARS)

/**
 * selectLanguage: memilih bahasa keluaran (surat atau jawaban).
 *
 * Parameter: `opts.requested` permintaan eksplisit (nilai bebas); `opts.jobText` teks lowongan. Nilai kembali: 'id' atau 'en'.
 *
 * Aturan: (1) permintaan eksplisit 'id' atau 'en' menang; (2) selain itu deteksi bahasa dari `languageSample(jobText)`; Inggris hanya bila lowongan jelas berbahasa Inggris (sedikitnya 8 kata, rasio kata henti Inggris >= 0,10 dan >= 1,5 kali rasio Indonesia); (3) selain itu bawaan Bahasa Indonesia.
 *
 * Kalau diubah: bawaan 'id' disengaja karena sebagian besar lowongan target berbahasa Indonesia; melonggarkan ambang Inggris membuat lowongan campuran mendapat surat Inggris.
 */
export function selectLanguage(opts: { requested?: unknown; jobText?: string } = {}): OutputLanguage {
  // Bahasa yang diminta pemanggil, dinormalkan.
  const asked = normalizeLanguageName(opts.requested)
  // Permintaan eksplisit ('id' atau 'en') menang; langsung kembalikan.
  if (asked !== 'auto') return asked
  // Permintaan `auto`: deteksi bahasa dari cuplikan teks lowongan (kosong bila tidak ada).
  const d = detectLanguage(languageSample(opts.jobText ?? ''))
  // Pilih Inggris hanya bila ada minimal 8 token, rasio Inggris minimal 0,10, dan minimal 1,5 kali rasio Indonesia (jelas berbahasa Inggris).
  if (d.tokens >= 8 && d.enRatio >= 0.1 && d.enRatio >= 1.5 * d.idRatio) return 'en'
  // Selain itu bawaan Bahasa Indonesia.
  return 'id'
}

/**
 * languageName: nama bahasa untuk ditampilkan: 'en' menjadi "English", selain itu "Bahasa Indonesia".
 */
export const languageName = (lang: OutputLanguage) => (lang === 'en' ? 'English' : 'Bahasa Indonesia')

/**
 * languageInstruction: kalimat instruksi bahasa untuk prompt. Nama orang, nama perusahaan, dan istilah teknis tidak diterjemahkan. Versi Indonesia juga melarang menyisipkan huruf non-Latin (menanggapi 11 surat yang memuat huruf asing).
 */
/** Kalimat instruksi bahasa untuk prompt. Nama diri, perusahaan, dan istilah teknis tidak diterjemahkan. */
export function languageInstruction(lang: OutputLanguage): string {
  // Ternary (`kondisi ? a : b`): bila bahasanya Inggris...
  return lang === 'en'
    // ...kalimat instruksi Inggris: tulis seluruhnya dalam bahasa Inggris, biarkan nama dan istilah teknis.
    ? 'Write the entire output in English. Keep names, company names and technical terms as they are.'
    // ...selain itu kalimat instruksi Indonesia: tulis dalam bahasa Indonesia baku, biarkan nama dan istilah teknis, jangan pakai bahasa lain atau huruf non-Latin.
    : 'Tulis seluruh keluaran dalam Bahasa Indonesia yang baku dan profesional. Nama orang, nama perusahaan, dan istilah teknis tetap seperti aslinya. Jangan menulis dalam bahasa lain dan jangan menyisipkan huruf non-Latin.'
}

/**
 * GROUNDING_RULES: aturan dasar fakta untuk prompt CV dan surat lamaran (bahasa Inggris karena prompt model berbahasa Inggris): hanya pakai fakta di profil, jangan mengarang angka atau persen atau nama, jangan menebak bila data kosong, dan keluarkan dokumen akhir saja tanpa penalaran, catatan, atau tag `<think>`.
 *
 * Kalau diubah: melemahkan aturan ini membuka kembali masalah CV yang menambah angka dan sertifikasi rekaan; `checkGrounding` di bawah menangkap yang lolos.
 */
/** Aturan dasar fakta untuk prompt (CV dan surat lamaran). Bahasa Inggris karena prompt model berbahasa Inggris. */
export const GROUNDING_RULES = [
  // Aturan 1: pakai HANYA fakta yang ada di profil; jangan mengarang.
  'Use ONLY facts that appear in the candidate profile above. Do not invent anything.',
  // Aturan 2: dilarang mengarang angka, persentase, metrik, ukuran tim, tanggal, perusahaan, jabatan, gelar, proyek, sertifikasi, atau penghargaan; angka hanya boleh bila ada di profil.
  'Do NOT invent numbers, percentages, metrics, team sizes, dates, employers, job titles, degrees, projects, certifications or awards. A number may be used only if it appears in the profile.',
  // Aturan 3: bila capaian biasanya berangka tetapi profil tidak punya angka, uraikan tanpa angka.
  'If an achievement would normally carry a number but the profile has none, describe the work without a number.',
  // Aturan 4: bila informasi tidak ada, katakan terus terang (mis. "Not provided") atau lewati; jangan tebak.
  'If information is missing, say so plainly (for example "Not provided") or leave that optional item out. Never fill the gap with plausible guesses.',
  // Aturan 5: keluarkan hanya dokumen akhir, tanpa penalaran, catatan, tag think, atau pengantar. Kelima kalimat ini disisipkan ke prompt (lihat `buildCvPrompt` dan sejenisnya di pemanggil) sebagai lapisan pertama pencegah halusinasi.
  'Output ONLY the final document. Do not output your reasoning, analysis, notes, <think> tags or any preamble.',
]

// ───────────────────────────────────────────────────────────── struktur CV

/**
 * SectionKey: nama seksi CV yang dikenali (tipe gabungan literal): summary, competencies, experience, projects, education, certifications, skills.
 */
type SectionKey = 'summary' | 'competencies' | 'experience' | 'projects' | 'education' | 'certifications' | 'skills'

/**
 * SECTION_PATTERNS: aturan ketat pengenal judul seksi CV: pasangan [kunci seksi, regex]. Setiap regex berjangkar penuh (`^...$`) pada judul berhuruf kapital, dalam bahasa Inggris dan Indonesia (mis. PROFESSIONAL SUMMARY, RINGKASAN PROFESIONAL, PENGALAMAN KERJA, TECHNICAL SKILLS, KETERAMPILAN TEKNIS). `(?:...)` = kelompok tanpa menangkap; tanda `?` setelahnya = opsional.
 */
const SECTION_PATTERNS: Array<[SectionKey, RegExp]> = [
  // Seksi ringkasan: judul seperti SUMMARY, PROFILE, OBJECTIVE, RINGKASAN, PROFIL, TENTANG SAYA (huruf kapital, utuh dari awal `^` sampai akhir `$`).
  ['summary', /^(?:PROFESSIONAL SUMMARY|CAREER SUMMARY|SUMMARY|PROFESSIONAL PROFILE|PROFILE|OBJECTIVE|CAREER OBJECTIVE|RINGKASAN(?: PROFESIONAL)?|PROFIL(?: PROFESIONAL)?|TENTANG SAYA)$/],
  // Seksi kompetensi: CORE COMPETENCIES, KEY SKILLS, KOMPETENSI.
  ['competencies', /^(?:CORE COMPETENCIES|KEY SKILLS|CORE SKILLS|KOMPETENSI(?: INTI| UTAMA)?)$/],
  // Seksi pengalaman: EXPERIENCE, WORK EXPERIENCE, EMPLOYMENT HISTORY, PENGALAMAN (KERJA), RIWAYAT PEKERJAAN.
  ['experience', /^(?:PROFESSIONAL EXPERIENCE|WORK EXPERIENCE|EXPERIENCE|EMPLOYMENT HISTORY|WORK HISTORY|PENGALAMAN(?: KERJA| PROFESIONAL)?|RIWAYAT (?:PEKERJAAN|KERJA))$/],
  // Seksi proyek: PROJECTS, KEY PROJECTS, PROYEK.
  ['projects', /^(?:KEY PROJECTS|SELECTED PROJECTS|PROJECTS|PROYEK(?: UTAMA)?|PROJEK)$/],
  // Seksi pendidikan: EDUCATION, EDUCATIONAL BACKGROUND, ACADEMIC BACKGROUND, PENDIDIKAN.
  ['education', /^(?:EDUCATION(?: (?:&|AND) TRAINING)?|EDUCATIONAL BACKGROUND|ACADEMIC BACKGROUND|ACADEMIC QUALIFICATIONS|PENDIDIKAN(?: (?:&|DAN) PELATIHAN)?)$/],
  // Seksi sertifikasi dan capaian: CERTIFICATIONS, ACHIEVEMENTS, SERTIFIKASI, CAPAIAN.
  ['certifications', /^(?:CERTIFICATIONS?(?: (?:&|AND) (?:ACHIEVEMENTS|AWARDS))?|ACHIEVEMENTS|SERTIFIKASI(?: (?:&|DAN) (?:CAPAIAN|PENGHARGAAN))?|CAPAIAN)$/],
  // Seksi keterampilan: TECHNICAL SKILLS, SKILLS, KETERAMPILAN, KEAHLIAN.
  ['skills', /^(?:TECHNICAL SKILLS(?: (?:&|AND) TOOLS)?|SKILLS(?: (?:&|AND) TOOLS)?|TECHNICAL EXPERTISE|TECHNICAL PROFICIENCIES|KETERAMPILAN(?: TEKNIS)?|KEAHLIAN(?: TEKNIS)?)$/],
]

// LOOSE_PATTERNS: aturan longgar (tanpa jangkar `^$`, hanya batas kata `\b`) untuk judul yang tidak persis daftar ketat, mis. "EDUCATION & CERTIFICATIONS". Urutan penting: judul gabungan dipetakan ke seksi PERTAMA yang cocok (projects, education, certifications, experience, summary, competencies, skills).
// Pencocokan longgar untuk judul yang tidak persis daftar di atas ("EDUCATION & CERTIFICATIONS", "SKILLS & TOOLS").
// Urutannya penting: judul gabungan dipetakan ke seksi pertama yang cocok. Hanya dipakai bila baris itu terlihat
// seperti judul (huruf kapital semua, bertanda markdown, atau berakhir titik dua).
const LOOSE_PATTERNS: Array<[SectionKey, RegExp]> = [
  // Longgar: kata proyek di mana saja dalam judul.
  ['projects', /\b(?:PROJECTS?|PROYEK|PROJEK)\b/],
  // Longgar: kata pendidikan atau akademik.
  ['education', /\b(?:EDUCATION|EDUCATIONAL|PENDIDIKAN|ACADEMIC)\b/],
  // Longgar: sertifikasi, sertifikat, penghargaan, lisensi, dan sejenisnya.
  ['certifications', /\b(?:CERTIFICATIONS?|CERTIFICATES?|SERTIFIKA\w*|ACHIEVEMENTS?|AWARDS?|CAPAIAN|PENGHARGAAN|LICENSES?)\b/],
  // Longgar: pengalaman, pekerjaan, riwayat.
  ['experience', /\b(?:EXPERIENCE|EMPLOYMENT|WORK HISTORY|PENGALAMAN|RIWAYAT)\b/],
  // Longgar: ringkasan, profil, tentang saya.
  ['summary', /\b(?:SUMMARY|PROFILE|OBJECTIVE|RINGKASAN|PROFIL|ABOUT ME|TENTANG SAYA)\b/],
  // Longgar: kompetensi.
  ['competencies', /\b(?:COMPETENCIES|KOMPETENSI)\b/],
  // Longgar: keterampilan, keahlian, alat (tools).
  ['skills', /\b(?:SKILLS?|KEAHLIAN|KETERAMPILAN|EXPERTISE|PROFICIENCIES|TOOLS)\b/],
]

/**
 * strictKey: mencari kunci seksi dari judul memakai SECTION_PATTERNS; null bila tidak ada yang cocok.
 */
const strictKey = (name: string): SectionKey | null => {
  // Telusuri pola ketat berurutan; kunci pertama yang polanya cocok dengan nama judul dikembalikan.
  for (const [key, re] of SECTION_PATTERNS) if (re.test(name)) return key
  // Tidak ada yang cocok: null (bukan judul seksi yang dikenal).
  return null
}

/**
 * headingKey: menentukan apakah sebuah baris adalah judul seksi, dan seksi apa.
 *
 * Parameter: `line` satu baris teks CV. Nilai kembali: SectionKey atau null.
 *
 * Langkah kerja: (1) baris kosong, lebih dari 60 karakter, atau berisi `|` (baris peran | perusahaan) bukan judul; (2) bersihkan tanda markdown (`# * _` dan backtick dan titik dua), ratakan spasi, ubah ke huruf kapital; (3) cocok persis daftar ketat: itulah hasilnya; (4) bila baris "terlihat seperti judul" (bertanda markdown, atau huruf kapital semua, atau berakhir titik dua), tidak lebih dari 6 kata, tanpa angka, dan tidak berakhir koma/titik/titik koma, coba daftar longgar; (5) bentuk "Skills: React, TypeScript" (judul diikuti isi di baris yang sama): hanya nama judul baku yang dikenali.
 *
 * Kalau diubah: syarat "terlihat seperti judul" mencegah kalimat biasa yang kebetulan memuat kata "experience" dianggap judul.
 */
function headingKey(line: string): SectionKey | null {
  // Pangkas spasi tepi baris.
  const raw = line.trim()
  // Bukan judul bila baris kosong, lebih dari 60 karakter, atau memuat `|` (biasanya baris tabel atau info kontak).
  if (!raw || raw.length > 60 || raw.includes('|')) return null
  // Bentuk pembanding: buang penanda markdown (`#`, `*`, `_`, backtick, titik dua), ratakan spasi, ubah ke huruf besar.
  const t = raw.replace(/[#*_`:]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase()
  // Hanya judul pendek (maksimal 40 karakter) yang diuji.
  if (t && t.length <= 40) {
    // Uji dengan pola ketat dulu.
    const exact = strictKey(t)
    // Cocok: kembalikan kuncinya.
    if (exact) return exact
    // `marked`: baris bertanda markdown: diawali `#` (1 sampai 6 kali) lalu spasi, atau `**`/`__`, atau diakhiri `**`/`__`, atau diakhiri titik dua. `caps`: seluruh baris sudah huruf kapital.
    const marked = /^(?:#{1,6}\s|\*\*|__)/.test(raw) || /(?:\*\*|__)$/.test(raw) || raw.endsWith(':')
    // `caps` = baris aslinya sudah huruf besar semua.
    const caps = raw === raw.toUpperCase()
    // Uji pola longgar hanya bila baris tampak seperti judul (bertanda markdown atau huruf besar semua), pendek (maksimal 6 kata), tanpa angka, dan tidak berakhir koma, titik, atau titik koma.
    if ((marked || caps) && t.split(' ').length <= 6 && !/\d/.test(t) && !/[.,;]$/.test(raw)) {
      // Cocokkan dengan pola longgar berurutan; yang pertama cocok menang.
      for (const [key, re] of LOOSE_PATTERNS) if (re.test(t)) return key
    }
  }
  // "Skills: React, TypeScript": judul diikuti isi pada baris yang sama. Hanya nama judul baku yang dikenali.
  // Regex: `^[#*_\s]*` awalan penanda opsional, `([^:|]{3,40}?)` grup 1 = nama judul (3 sampai 40 karakter selain titik dua dan `|`, sesedikit mungkin), `[*_\s]*` penanda penutup opsional, `:\s*\S` titik dua lalu isi yang tidak kosong. Contoh yang cocok: "Skills: React".
  const inline = raw.match(/^[#*_\s]*([^:|]{3,40}?)[*_\s]*:\s*\S/)
  // Bila baris berbentuk "Judul: isi", nilai judulnya (grup 1) dibersihkan dengan cara yang sama dan diuji dengan pola ketat saja.
  if (inline) return strictKey(inline[1].replace(/[#*_`]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase())
  // Bukan judul: null.
  return null
}

/**
 * parseCvSections: memecah CV menjadi seksi.
 *
 * Parameter: `text` teks CV. Nilai kembali: `Map<SectionKey, string[]>`: baris isi per seksi (tanpa baris judul). Baris sebelum judul pertama dan baris seksi yang tidak dikenal ikut menjadi isi seksi sebelumnya (atau diabaikan bila belum ada seksi).
 *
 * Catatan sintaks: `out.get(current)!.push(line)`: tanda seru `!` (non-null assertion) memberi tahu TypeScript bahwa kunci pasti ada karena baru saja dibuat di atas.
 */
/** Baris isi per seksi (tanpa baris judul). Seksi yang tidak dikenal ikut menjadi isi seksi sebelumnya. */
export function parseCvSections(text: string): Map<SectionKey, string[]> {
  // Peta hasil: kunci seksi ke daftar baris isinya.
  const out = new Map<SectionKey, string[]>()
  // Seksi yang sedang dibaca (awalnya belum ada).
  let current: SectionKey | null = null
  // Telusuri teks baris demi baris.
  for (const line of text.split('\n')) {
    // Apakah baris ini judul seksi.
    const key = headingKey(line)
    // Bila ya:
    if (key) {
      // Mulai seksi baru.
      current = key
      // Daftarkan seksi di peta bila belum ada (judul yang sama dua kali tidak menimpa isi).
      if (!out.has(key)) out.set(key, [])
      // Lanjut ke baris berikutnya; baris judul tidak ikut jadi isi.
      continue
    }
    // Baris biasa masuk ke seksi yang sedang dibaca (tanda `!` meyakinkan TypeScript bahwa kuncinya pasti ada); baris sebelum judul pertama diabaikan.
    if (current) out.get(current)!.push(line)
  }
  // Kembalikan peta seksi.
  return out
}

/**
 * ValidateCvOptions: opsi validasi CV. `allowedContext` = teks yang boleh memuat huruf non-Latin (nama, perusahaan); `requireEducation` = wajibkan seksi Pendidikan (bawaan true; false bila profil memang tidak punya data pendidikan); `minWords` = batas kata minimal (bawaan 80).
 */
export interface ValidateCvOptions {
  /** Teks yang boleh memuat huruf non-Latin (nama, perusahaan). */
  allowedContext?: string
  /** Wajibkan seksi Pendidikan (bawaan true; false bila profil memang tidak punya data pendidikan). */
  requireEducation?: boolean
  // Jumlah kata minimal CV; bila kosong dipakai 80.
  minWords?: number
}

/**
 * validateCv: memeriksa apakah sebuah CV layak diterima.
 *
 * Valid bila: tidak kosong; bukan penalaran bocor; tanpa huruf asing yang menyusup; tanpa placeholder; memuat seksi Ringkasan, Pengalaman, Pendidikan (bila diharapkan), dan Keterampilan atau Kompetensi Inti; dan tidak lebih pendek dari `minWords` (bawaan 80). Seksi Proyek dan Sertifikasi opsional: boleh ada hanya bila profil memuatnya (diperiksa oleh `checkGrounding`).
 *
 * Nilai kembali: ValidationResult. Kosong langsung ditolak dengan alasan 'empty'; selain itu semua alasan dikumpulkan.
 *
 * Kalau diubah: menghapus pemeriksaan seksi membuat CV tanpa Pengalaman lolos; `requireEducation: false` dipakai agar profil tanpa pendidikan tidak selalu ditolak.
 */
/**
 * CV valid bila: tidak kosong, bukan penalaran bocor, tanpa huruf asing menyusup, tanpa placeholder, memuat seksi
 * Ringkasan, Pengalaman, Pendidikan (bila diharapkan), dan Keterampilan atau Kompetensi Inti, dan tidak terlalu pendek.
 * Seksi Proyek dan Sertifikasi opsional: hanya boleh ada bila profil memuatnya (diperiksa oleh checkGrounding).
 */
export function validateCv(text: string, opts: ValidateCvOptions = {}): ValidationResult {
  // Daftar kode alasan penolakan.
  const reasons: ReasonCode[] = []
  // Keterangan tiap alasan.
  const details: string[] = []
  // Hitung jumlah kata.
  const words = wordCount(text)
  // Teks kosong...
  if (!text.trim()) {
    // ...tolak langsung: tidak ada pemeriksaan lain yang berarti.
    return { valid: false, reasons: ['empty'], details: ['keluaran kosong setelah dibersihkan'], warnings: [], wordCount: 0 }
  }
  // Cek penalaran bocor.
  if (looksLikeReasoning(text)) {
    // Catat alasannya...
    reasons.push('reasoning_leak')
    // ...dan keterangannya.
    details.push('teks berisi penalaran model, bukan CV')
  }
  // Cek huruf asing, dengan karakter yang diizinkan dari profil.
  const stray = findStrayScripts(text, opts.allowedContext)
  // Ada huruf asing:
  if (stray.length > 0) {
    // Catat alasan,
    reasons.push('stray_script')
    // dan huruf-huruf asing yang ditemukan.
    details.push(`huruf non-Latin: ${stray.join(' ')}`)
  }
  // Cek isian templat yang belum diisi.
  const ph = text.match(PLACEHOLDER_RE)
  // Ada yang tersisa:
  if (ph) {
    // Catat alasan,
    reasons.push('placeholder')
    // dan potongan yang ditemukan.
    details.push(`placeholder belum diisi: ${ph[0]}`)
  }
  // Urai CV menjadi seksi.
  const sections = parseCvSections(text)
  // Daftar seksi wajib yang hilang.
  const missing: string[] = []
  // Ringkasan wajib.
  if (!sections.has('summary')) missing.push('summary')
  // Pengalaman wajib.
  if (!sections.has('experience')) missing.push('experience')
  // Pendidikan wajib, kecuali pemanggil menyatakan tidak (`requireEducation: false`).
  if (opts.requireEducation !== false && !sections.has('education')) missing.push('education')
  // Keterampilan atau kompetensi, salah satu cukup.
  if (!sections.has('skills') && !sections.has('competencies')) missing.push('skills')
  // Ada seksi yang hilang:
  if (missing.length > 0) {
    // Catat alasan,
    reasons.push('missing_sections')
    // dan seksi apa saja yang hilang.
    details.push(`seksi hilang: ${missing.join(', ')}`)
  }
  // Cek panjang: terlalu sedikit kata (bawaan minimal 80).
  if (words < (opts.minWords ?? 80)) {
    // Catat alasan,
    reasons.push('too_short')
    // dan jumlah katanya.
    details.push(`hanya ${words} kata`)
  }
  // Kembalikan hasil: valid bila tidak ada satu pun alasan penolakan; peringatan kosong untuk CV.
  return { valid: reasons.length === 0, reasons, details, warnings: [], wordCount: words }
}

/**
 * ValidateLetterOptions: opsi validasi surat. `language` = bahasa yang diminta (bila diisi, bahasa terdeteksi yang berbeda memunculkan peringatan lunak); `allowedContext`; `minWords` (bawaan 60); `maxWords` (bawaan 600).
 */
export interface ValidateLetterOptions {
  // Bahasa yang diminta; bila diisi, dibandingkan dengan bahasa yang terdeteksi.
  language?: OutputLanguage
  // Karakter non-Latin yang diizinkan (mis. dari nama di profil).
  allowedContext?: string
  // Jumlah kata minimal; bila kosong dipakai 60.
  minWords?: number
  // Jumlah kata maksimal; bila kosong dipakai 600.
  maxWords?: number
}

/**
 * validateCoverLetter: memeriksa apakah sebuah surat lamaran layak diterima.
 *
 * Valid bila: tidak kosong; bukan penalaran bocor; bukan JSON atau daftar; tanpa huruf asing; tanpa placeholder; panjang wajar (60 sampai 600 kata bawaan); dan sedikitnya tiga kalimat (kalimat = potongan berkata minimal 3). Salam pembuka tidak diwajibkan karena prompt meminta badan surat saja. Bahasa yang tidak sesuai permintaan hanya peringatan lunak `language_mismatch`, bukan penolakan.
 *
 * Nilai kembali: ValidationResult (alasan, detail, peringatan, jumlah kata).
 *
 * Kalau diubah: bila peringatan bahasa dijadikan penolakan di sini, surat yang bagus tetapi berbahasa lain langsung dibuang; keputusan memakai teks itu sebagai cadangan ada di `acceptCoverLetter`.
 */
/**
 * Surat lamaran valid bila: tidak kosong, bukan penalaran bocor, bukan JSON atau daftar, tanpa huruf asing menyusup,
 * tanpa placeholder, panjang wajar, dan sedikitnya tiga kalimat. Salam pembuka tidak diwajibkan karena prompt
 * meminta badan surat saja. Bahasa yang tidak sesuai permintaan hanya peringatan lunak (language_mismatch).
 */
export function validateCoverLetter(text: string, opts: ValidateLetterOptions = {}): ValidationResult {
  // Daftar kode alasan penolakan.
  const reasons: ReasonCode[] = []
  // Keterangan tiap alasan.
  const details: string[] = []
  // Peringatan lunak (bahasa tidak sesuai).
  const warnings: OutputWarning[] = []
  // Hitung jumlah kata.
  const words = wordCount(text)
  // Teks kosong...
  if (!text.trim()) {
    // ...tolak langsung.
    return { valid: false, reasons: ['empty'], details: ['keluaran kosong setelah dibersihkan'], warnings, wordCount: 0 }
  }
  // Cek penalaran bocor.
  if (looksLikeReasoning(text)) {
    // Catat alasan,
    reasons.push('reasoning_leak')
    // dan keterangannya (bahasa surat).
    details.push('teks berisi penalaran model, bukan surat')
  }
  // Cek huruf asing.
  const stray = findStrayScripts(text, opts.allowedContext)
  // Ada huruf asing:
  if (stray.length > 0) {
    // Catat alasan,
    reasons.push('stray_script')
    // dan huruf yang ditemukan.
    details.push(`huruf non-Latin: ${stray.join(' ')}`)
  }
  // Cek isian templat yang belum diisi.
  const ph = text.match(PLACEHOLDER_RE)
  // Ada yang tersisa:
  if (ph) {
    // Catat alasan,
    reasons.push('placeholder')
    // dan potongan yang ditemukan.
    details.push(`placeholder belum diisi: ${ph[0]}`)
  }
  // Pecah per kalimat dengan lookbehind `(?<=[.!?])\s+` (spasi yang didahului tanda akhir kalimat), lalu hanya hitung potongan yang memuat minimal tiga kata.
  const sentences = text.split(/(?<=[.!?])\s+/).filter((x) => wordCount(x) >= 3).length
  // Teks yang diawali `{` atau `[` dianggap JSON atau daftar, bukan surat.
  const startsLikeData = /^\s*[{[]/.test(text)
  // Banyaknya baris judul markdown (`#` sampai `######` di awal baris). Surat yang memuat judul ditolak sebagai bukan badan surat.
  const headingLines = text.split('\n').filter((l) => /^\s*#{1,6}\s/.test(l)).length
  // Bukan badan surat bila: diawali `{` atau `[` (JSON), ada baris judul markdown, atau kalimat kurang dari tiga.
  if (startsLikeData || headingLines > 0 || sentences < 3) {
    // Catat alasan,
    reasons.push('not_a_letter')
    // dan keterangannya.
    details.push('bukan badan surat (JSON, judul markdown, atau kurang dari tiga kalimat)')
  }
  // Cek panjang: terlalu sedikit kata (bawaan minimal 60).
  if (words < (opts.minWords ?? 60)) {
    // Catat alasan,
    reasons.push('too_short')
    // dan jumlah katanya.
    details.push(`hanya ${words} kata`)
  }
  // Cek panjang: terlalu banyak kata (bawaan maksimal 600).
  if (words > (opts.maxWords ?? 600)) {
    // Catat alasan,
    reasons.push('too_long')
    // dan jumlah katanya.
    details.push(`${words} kata`)
  }
  // Hanya bila pemanggil menyebut bahasa yang diminta: deteksi bahasa surat; bila terdeteksi dan berbeda, tambahkan peringatan `language_mismatch` (bukan alasan penolakan).
  if (opts.language) {
    // Deteksi bahasa surat.
    const d = detectLanguage(text)
    // Kalau terdeteksi (bukan `unknown`) dan berbeda dari yang diminta...
    if (d.lang !== 'unknown' && d.lang !== opts.language) {
      // ...tambah peringatan lunak (bukan penolakan; hasil tetap dipakai).
      warnings.push({
        // Jenis peringatan: bahasa tidak sesuai.
        kind: 'language_mismatch',
        // Nilai yang ditandai: bahasa yang terdeteksi.
        values: [d.lang],
        // Jumlah nilai: 1.
        count: 1,
        // Pesan untuk pengguna: bahasa diminta vs terdeteksi.
        message: `Bahasa surat tidak sesuai permintaan (diminta ${languageName(opts.language)}, terdeteksi ${languageName(d.lang)}).`,
      })
    }
  }
  // Kembalikan hasil: valid bila tidak ada alasan penolakan; peringatan ikut dibawa.
  return { valid: reasons.length === 0, reasons, details, warnings, wordCount: words }
}

// ───────────────────────────────────────────────────────────── dasar fakta (grounding)

/**
 * ProfileLike: bentuk minimal profil kandidat yang dibaca pemeriksa fakta. Semua kolom opsional (`?`). `workExperiences`, `education`, `projects`, `certifications`, dan `achievements` (baris penghargaan dari profile-context.ts; fakta sah untuk surat) menjadi sumber angka dan nama yang boleh disebut.
 */
export interface ProfileLike {
  // Nama depan.
  firstName?: string
  // Nama belakang.
  lastName?: string
  // Jabatan terkini.
  currentTitle?: string
  // Email.
  email?: string
  // Telepon.
  phone?: string
  // Lokasi.
  location?: string
  // URL LinkedIn.
  linkedinUrl?: string
  // Lama pengalaman (tahun), bisa teks atau angka.
  yearsOfExperience?: string | number
  // Daftar keterampilan.
  skills?: string[]
  // Ringkasan diri.
  summary?: string
  // Daftar pengalaman kerja (jabatan, perusahaan, tanggal mulai dan selesai, deskripsi).
  workExperiences?: Array<{ role_title?: string; company_name?: string; start_date?: string; end_date?: string; description?: string }>
  // Daftar pendidikan (gelar, bidang, institusi, tahun mulai dan selesai).
  education?: Array<{ degree?: string; field_of_study?: string; institution?: string; start_year?: number; end_year?: number }>
  // Daftar proyek (teks).
  projects?: string[]
  // Daftar sertifikasi (teks).
  certifications?: string[]
  /** Baris penghargaan dan publikasi (services/profile-context.ts). Fakta sah untuk surat, bukan pengecualian angka. */
  achievements?: string[]
}

/**
 * GroundingSource: sumber fakta untuk pemeriksa. `text` = seluruh fakta sebagai teks bebas (angka, nama proyek, dan perusahaan dicari di sini); `employers` dan `institutions` = daftar nama dari riwayat kerja dan pendidikan; `extraNumbers` = angka turunan yang sah (lama kerja dari tanggal, jumlah entri, dan sejenisnya).
 */
export interface GroundingSource {
  /** Seluruh fakta sumber sebagai teks bebas (angka, nama proyek, dan perusahaan dicari di sini). */
  text: string
  // Daftar nama perusahaan tempat bekerja, untuk memeriksa klaim perusahaan.
  employers?: string[]
  // Daftar nama institusi pendidikan.
  institutions?: string[]
  /** Angka turunan yang sah: lama kerja dari tanggal, jumlah entri, dan sejenisnya. */
  extraNumbers?: number[]
}

/**
 * buildGroundingSource: menyusun sumber fakta dari profil kandidat.
 *
 * Parameter: `profile` profil; `now` tanggal acuan (bawaan sekarang; hanya dipakai menghitung lama kerja yang masih berjalan). Nilai kembali: GroundingSource.
 *
 * Langkah kerja: (1) kumpulkan semua nilai profil ke satu teks (nama, kontak, lokasi, keterampilan, ringkasan, tiap pengalaman, pendidikan, proyek, sertifikasi, penghargaan); (2) hitung angka turunan: selisih tahun mulai dan selesai tiap pekerjaan (dan selisih +1; alasan pastinya tidak tercatat di kode, kemungkinan agar hitungan yang inklusif terhadap tahun mulai dan selesai juga lolos), lama tiap pendidikan, tahun pengalaman yang dinyatakan, serta jumlah pekerjaan, pendidikan, dan keterampilan; (3) daftar perusahaan dan institusi dipisah untuk pemeriksaan nama.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: angka turunan inilah yang membuat kalimat seperti "5 tahun pengalaman" tidak ditandai bila hasil hitung riwayat kerja cocok; menghapusnya memperbanyak peringatan palsu.
 */
/** Susun sumber fakta dari profil kandidat. `now` hanya dipakai untuk menghitung lama kerja yang masih berjalan. */
export function buildGroundingSource(profile: ProfileLike, now: Date = new Date()): GroundingSource {
  // Wadah potongan teks fakta, dikumpulkan lalu digabung.
  const parts: string[] = []
  // `add` menambah satu nilai ke daftar teks bila tidak kosong (`String(v).trim() !== ''`); nilai null atau undefined dilewati.
  const add = (v: unknown) => { if (v !== undefined && v !== null && String(v).trim() !== '') parts.push(String(v)) }
  // Masukkan nama depan, nama belakang, jabatan, email, dan telepon.
  add(profile.firstName); add(profile.lastName); add(profile.currentTitle); add(profile.email); add(profile.phone)
  // Masukkan lokasi, URL LinkedIn, dan lama pengalaman.
  add(profile.location); add(profile.linkedinUrl); add(profile.yearsOfExperience)
  // Masukkan keterampilan (digabung koma) dan ringkasan.
  add((profile.skills ?? []).join(', ')); add(profile.summary)
  // Daftar angka turunan yang sah (lama kerja dan sejenisnya).
  const extra: number[] = []
  // Tahun berjalan dari jam (`now`) untuk pengalaman yang masih berjalan.
  const year = now.getFullYear()
  // Telusuri tiap pengalaman kerja.
  for (const w of profile.workExperiences ?? []) {
    // Masukkan jabatan, perusahaan, tanggal, dan deskripsi.
    add(w.role_title); add(w.company_name); add(w.start_date); add(w.end_date); add(w.description)
    // Tahun mulai: ambil empat digit pertama dari teks tanggal (`/\d{4}/`); `?.[0]` aman bila tidak ada kecocokan. Tahun selesai di bawah: "present/sekarang/now" atau tanpa tanggal selesai dihitung tahun ini.
    const s = Number(String(w.start_date ?? '').match(/\d{4}/)?.[0])
    // Tahun selesai: bila tanggal selesai berisi "present", "sekarang", atau "now", atau kosong, pakai tahun sekarang; selain itu ambil empat digit pertamanya.
    const e = /present|sekarang|now/i.test(String(w.end_date ?? '')) || !w.end_date ? year : Number(String(w.end_date).match(/\d{4}/)?.[0])
    // Bila kedua tahun valid dan selesai tidak lebih awal dari mulai, tambahkan selisih tahun dan selisih + 1 sebagai angka sah (karena "3 tahun" bisa berarti 3 atau 4 hitungan inklusif).
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) extra.push(e - s, e - s + 1)
  }
  // Telusuri tiap pendidikan.
  for (const e of profile.education ?? []) {
    // Masukkan gelar, bidang, institusi, tahun mulai, dan tahun selesai.
    add(e.degree); add(e.field_of_study); add(e.institution); add(e.start_year); add(e.end_year)
    // Bila tahun lengkap, selisihnya (lama kuliah) juga angka sah.
    if (e.start_year && e.end_year && e.end_year >= e.start_year) extra.push(e.end_year - e.start_year)
  }
  // Masukkan tiap proyek.
  for (const p of profile.projects ?? []) add(p)
  // Masukkan tiap sertifikasi.
  for (const c of profile.certifications ?? []) add(c)
  // Masukkan tiap baris penghargaan.
  for (const a of profile.achievements ?? []) add(a)
  // Lama pengalaman total sebagai angka.
  const yoe = Number(profile.yearsOfExperience)
  // Bila valid, jadi angka sah.
  if (Number.isFinite(yoe)) extra.push(yoe)
  // Jumlah entri (pekerjaan, pendidikan, keterampilan) juga angka yang sah, karena surat sering menulis "tiga pengalaman" atau "5 keterampilan".
  extra.push((profile.workExperiences ?? []).length, (profile.education ?? []).length, (profile.skills ?? []).length)
  // Kembalikan objek sumber fakta:
  return {
    // teks seluruh fakta, dipisah baris baru,
    text: parts.join('\n'),
    // daftar perusahaan (tanpa nilai kosong),
    employers: (profile.workExperiences ?? []).map((w) => String(w.company_name ?? '')).filter(Boolean),
    // daftar institusi (tanpa nilai kosong),
    institutions: (profile.education ?? []).map((e) => String(e.institution ?? '')).filter(Boolean),
    // dan angka turunan yang sah.
    extraNumbers: extra,
  }
}

/**
 * normalizeForMatch: menyeragamkan teks untuk pembandingan frasa: NFKC, huruf kecil, setiap deretan karakter bukan huruf atau angka menjadi satu spasi, `trim()`.
 */
const normalizeForMatch = (s: string) =>
  // Ubah ke huruf besar kecil seragam (NFKC lalu huruf kecil), ganti semua deretan non-huruf-non-angka dengan satu spasi, dan pangkas.
  s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * containsPhrase: apakah `phrase` ada sebagai KATA UTUH di teks `haystackNorm` (yang sudah dinormalkan). Kedua sisi diberi spasi (`" ${haystack} ".includes(" ${p} ")`) supaya "java" tidak cocok di dalam "javascript". Frasa kosong tidak pernah cocok.
 */
const containsPhrase = (haystackNorm: string, phrase: string) => {
  // Normalkan frasa yang dicari.
  const p = normalizeForMatch(phrase)
  // Frasa tidak kosong dan muncul sebagai kata utuh: kedua sisi diberi spasi (` teks `) supaya "Go" tidak cocok di dalam "Google".
  return p.length > 0 && ` ${haystackNorm} `.includes(` ${p} `)
}

// ───────────────────────────────────────────────────── pendeteksi entitas fiktif pada surat lamaran

/**
 * escapeRegExp: meng-escape karakter khusus regex pada teks bebas sebelum disisipkan ke `new RegExp(...)` (`\\$&` = backslash + teks yang cocok).
 */
// Escape karakter spesial regex (titik, bintang, kurung, dan sebagainya) dengan backslash agar nama bisa dipakai di dalam regex apa adanya.
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Nama yang sering dipakai model sebagai pengalaman rekaan. Tidak dipakai sebagai daftar hitam mutlak. */
// Daftar perusahaan terkenal (Google, Gojek, Tokopedia, Shopee, Microsoft, BCA, Telkom, dan seterusnya). Hanya dipakai `entityCandidates` untuk klaim kerja.
const KNOWN_EMPLOYERS = [
  // Perusahaan teknologi dan media (Google sampai Uber).
  'Google', 'Meta', 'Facebook', 'Instagram', 'Gojek', 'Tokopedia', 'Shopee', 'Grab', 'Uber',
  // Perusahaan lain (Microsoft sampai Cisco).
  'Microsoft', 'Amazon', 'Apple', 'Netflix', 'Salesforce', 'IBM', 'Oracle', 'Adobe', 'Cisco',
  // Perusahaan lain (Samsung sampai Airbnb).
  'Samsung', 'Intel', 'Nvidia', 'Spotify', 'Zoom', 'GitHub', 'Stripe', 'PayPal', 'Airbnb',
  // Perusahaan lain dan bank Indonesia (ByteDance sampai Telkom).
  'ByteDance', 'TikTok', 'LinkedIn', 'OpenAI', 'Anthropic', 'BCA', 'Mandiri', 'BRI', 'BNI', 'Telkom',
]

/**
 * ENTITY_STOP: kata yang bukan nama entitas (Indonesia, Jakarta, remote, office, team, dan kata sambung Indonesia). Calon entitas yang ternormalisasi sama dengan salah satu ini dibuang.
 */
const ENTITY_STOP = new Set([
  // Kata umum dan nama kota yang bukan entitas (Indonesia, Jakarta, remote, office, team).
  'indonesia', 'jakarta', 'bandung', 'surabaya', 'yogyakarta', 'remote', 'office', 'team',
  // Kata sambung Indonesia yang sering terdeteksi tidak sengaja.
  'yang', 'dan', 'dengan', 'untuk', 'dari', 'pada', 'saya', 'kami', 'ini', 'itu',
])

/**
 * entityCandidates: mengumpulkan calon nama perusahaan, proyek, atau sertifikasi dari pola klaim di teks.
 *
 * Teks yang tidak dikenal tidak langsung dianggap karangan: pemanggil (`checkGrounding`) memeriksanya terhadap sumber fakta dan konteks lowongan tujuan.
 *
 * Pola pemicu: "PT <Nama>"; "bekerja di / worked at / bergabung di / bergabung dengan / joined / magang di / intern at / pengalaman di / experience at <Nama>"; "memimpin proyek / led project <Nama>"; "sertifikasi / certified in <Nama>" (standar berangka seperti ISO 27001, SOC 2, NIST tidak dihitung entitas); serta nama perusahaan terkenal hanya bila muncul dalam klaim kerja. Nama = deret kata berawalan huruf kapital.
 *
 * Nilai kembali: daftar nama unik yang panjangnya wajar (maksimal 60 karakter, minimal 3 sesudah normalisasi, bukan ENTITY_STOP).
 *
 * Kalau diubah: "CV" sengaja TIDAK jadi pemicu (di surat lamaran biasanya berarti resume); menambahkannya membuat "CV ATS-friendly" ditandai palsu.
 */
/**
 * Calon nama entitas dari pola klaim pengalaman, proyek, dan sertifikasi. Teks yang tidak dikenal tidak
 * langsung dianggap karangan: pemanggil memeriksa terhadap sumber fakta dan konteks lowongan tujuan.
 */
function entityCandidates(text: string): string[] {
  // Himpunan nama kandidat (unik).
  const out = new Set<string>()
  // `add` membersihkan satu nama: buang tanda baca di ujung, awalan "di/at/pada/dari", awalan "PT"; simpan bila 1 sampai 60 karakter.
  // `add`: bersihkan satu nama lalu masukkan.
  const add = (raw: string) => {
    // Buang tanda baca di ujung, awalan "di/at/pada/dari", dan awalan "PT", lalu pangkas.
    const v = raw.replace(/[.,;:!?)\]}'"]+$/u, '').replace(/^(?:di|at|pada|dari)\s+/i, '').replace(/^PT\s+/, '').trim()
    // Simpan hanya bila tidak kosong dan maksimal 60 karakter.
    if (v.length > 0 && v.length <= 60) out.add(v)
  }
  // Nama entitas = deret kata berhuruf kapital saja, supaya "Tokopedia sebagai Software Engineer" terbaca "Tokopedia".
  // Kata pemicunya dicocokkan tanpa peduli huruf besar; nama sesudahnya wajib berawalan kapital.
  // Regex nama entitas: awal teks dengan spasi (`^\s+`), kata berawalan huruf kapital (`[A-Z][\p{L}0-9&.'’\-]*`), diikuti nol atau lebih kata berawalan kapital atau angka (atau tanda `&`). Jadi "Tokopedia sebagai Software Engineer" terbaca "Tokopedia" (berhenti di kata huruf kecil).
  const NAME = /^\s+([A-Z][\p{L}0-9&.'’\-]*(?:\s+(?:[A-Z0-9][\p{L}0-9&.'’\-]*|&))*)/u
  // `after(trigger, keep)`: untuk tiap kemunculan kata pemicu di teks, baca nama berawalan kapital tepat sesudahnya (regex NAME); simpan bila lolos fungsi `keep` (bawaan: selalu lolos).
  const after = (trigger: RegExp, keep: (v: string) => boolean = () => true) => {
    // Untuk tiap kemunculan pemicu (mis. "worked at") di teks...
    for (const m of text.matchAll(trigger)) {
      // ...coba baca nama berhuruf kapital tepat sesudahnya.
      const n = NAME.exec(text.slice((m.index ?? 0) + m[0].length))
      // Bila ada nama dan lolos penyaring `keep`, tambahkan.
      if (n && keep(n[1])) add(n[1])
    }
  }
  // Hanya PT: "CV" di surat lamaran hampir selalu berarti resume ("CV ATS-friendly"), bukan badan usaha.
  after(/\bPT\b/g)
  // "bergabung dengan" juga dipakai untuk perusahaan tujuan; nama itu lolos lewat konteks lowongan (allowedContext).
  after(/\b(?:bekerja di|worked at|work at|bergabung di|bergabung dengan|joined|magang di|intern(?:ed)? at|pengalaman (?:saya )?di|experience at)/giu)
  // Pemicu proyek ("memimpin proyek", "led a project", dan sejenisnya): nama proyek sesudahnya dikumpulkan.
  after(/\b(?:memimpin proyek|led (?:a )?project|mengelola proyek|worked on project)/giu)
  // Standar dan sertifikasi berangka (ISO 27001, SOC 2, NIST 800-53) adalah nama sertifikasi, bukan klaim entitas.
  after(/\b(?:sertifikasi|sertifikat|certified in|certification in)/giu, (v) => !/\b(?:ISO|IEC|SOC|PCI|NIST|ITIL|COBIT|TOGAF|PMI|PRINCE2)\b/i.test(v))
  // Perusahaan terkenal hanya dihitung dalam klaim kerja ("pengalaman di Google", "magang Tokopedia"), bukan setiap
  // sebutan: "lowongan ini saya temukan di LinkedIn" atau "mahir Google Sheets" bukan klaim pengalaman.
  // Perusahaan terkenal hanya dihitung dalam klaim kerja ("pengalaman di Google", "magang Tokopedia"), bukan setiap sebutan: "lowongan ini saya temukan di LinkedIn" atau "mahir Google Sheets" bukan klaim pengalaman. Regex `claim` dibangun per nama: kata kerja kerja/magang/pengalaman dst. dalam jarak 30 karakter, atau "di" di awal kalimat, lalu nama (di-escape), dengan pengecualian bila diikuti Sheets, Docs, Cloud, Ads, dan sejenisnya.
  // Untuk tiap perusahaan terkenal dalam daftar:
  for (const name of KNOWN_EMPLOYERS) {
    // Bentuk regex klaim: kata kerja pengalaman (bekerja, magang, worked, employee, role, dan sebagainya) atau awalan "di" lalu nama perusahaan sebagai kata utuh, kecuali diikuti produk seperti Sheets atau Docs.
    const claim = new RegExp(`(?:\\b(?:bekerja|kerja|magang|intern(?:ship)?|pengalaman|karyawan|engineer|worked|working|employee|role)\\b[^.\\n]{0,30}|(?:^|[.!?]\\s*)di\\s+)\\b${escapeRegExp(name)}\\b(?!\\s+(?:Sheets|Docs|Workspace|Cloud|Ads|Analytics|Drive|Teams|Office|Excel))`, 'i')
    // Kalau pola klaim cocok, nama perusahaan dikumpulkan sebagai kandidat.
    if (claim.test(text)) add(name)
  }
  // Kembalikan semua kandidat, disaring:
  return [...out].filter((v) => {
    // bentuk pembanding,
    const n = normalizeForMatch(v)
    // minimal 3 karakter dan bukan kata henti entitas.
    return n.length >= 3 && !ENTITY_STOP.has(n)
  })
}

/**
 * NumberToken: satu angka yang ditemukan di keluaran: `raw` teks tampil (mis. "30%" atau "5x"), `value` nilainya, `percent` apakah angka persen.
 */
interface NumberToken { raw: string; value: number; percent: boolean }

/**
 * PERCENT_AFTER: regex untuk teks sesudah angka yang menandakan persen: tanda `%`, `％` (lebar penuh), "persen", "percent", atau "per cent".
 */
const PERCENT_AFTER = /^\s*(?:%|％|persen\b|percent\b|per cent\b)/i

/**
 * toValue: mengubah teks angka menjadi bilangan. Bentuk ribuan ("1.000" atau "1,000.000": `^\d{1,3}(?:[.,]\d{3})+$`) dibuang pemisahnya; selain itu koma desimal diganti titik ("2,5" menjadi 2.5).
 */
function toValue(token: string): number {
  // Salin teks angka.
  let t = token
  // Bila formatnya pemisah ribuan (mis. "1.500" atau "1,500"), buang semua titik dan koma.
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(t)) t = t.replace(/[.,]/g, '')
  // Selain itu koma dianggap koma desimal gaya Indonesia dan diganti titik.
  else t = t.replace(',', '.')
  // Ubah menjadi angka (`Number`).
  return Number(t)
}

/**
 * CONNECTORS: kata sambung (and, dan, with, using, for, or, atau, to, untuk, dengan, &, in) yang bila mengikuti angka sesudah nama berhuruf kapital menandakan nomor versi ("React 18 dan ...").
 */
const CONNECTORS = new Set(['and', 'dan', 'with', 'using', 'for', 'or', 'atau', 'to', 'untuk', 'dengan', '&', 'in'])

/**
 * extractMetricNumbers: mengambil angka bermakna (metrik capaian) dari teks keluaran.
 *
 * Tahun, nomor kontak, nomor daftar bernomor, dan nomor versi atau standar tidak dihitung. Nilai kembali: daftar NumberToken.
 *
 * Langkah kerja: (1) bersihkan teks: samakan tanda hubung Unicode, buang alamat email, URL, nomor telepon, tanggal ISO, pecahan "a/b", dan "bulan-tahun"; (2) cari semua angka (`\d+(?:[.,]\d+)*`); (3) lewati angka yang menempel pada huruf sebelumnya (mis. "v2", "ES6"); (4) lewati angka yang diikuti huruf kecuali sufiks x, k, m, b, jt, rb; (5) lewati nomor daftar di awal baris ("1. ..."); (6) tandai persen (juga rentang "30-40 %"); (7) lewati bilangan bulat 1950 sampai 2100 yang bukan persen (tahun); (8) lewati nomor versi atau standar: angka sesudah kata berhuruf kapital ("React 18", "WCAG 2.1 AA", "ISO 27001") bila diikuti sambung atau tanda baca atau kata berhuruf kapital semua.
 *
 * Kalau diubah: setiap aturan lewat mencegah peringatan palsu; menghapus aturan tahun membuat "2024" ditandai sebagai angka tak berdasar.
 */
/** Angka bermakna (metrik) pada teks: tahun, nomor kontak, daftar bernomor, dan nomor versi tidak dihitung. */
function extractMetricNumbers(text: string): NumberToken[] {
  // Penyaringan awal berantai: `[‐‑‒–—−]` (aneka tanda hubung Unicode) menjadi "-"; email, URL, dan nomor telepon diganti spasi; tanggal "2024-05-01", pecahan "3/4" (atau "3.5/4"), dan "05/2024" dibuang agar bukan dianggap metrik.
  const cleaned = text
    // Samakan aneka tanda hubung Unicode dan tanda minus menjadi `-` biasa.
    .replace(/[‐‑‒–—−]/g, '-')
    // Buang alamat email (angka di dalamnya bukan metrik).
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ')
    // Buang URL (http, https, www) dan tautan linkedin.com.
    .replace(/https?:\/\/\S+|www\.\S+|linkedin\.com\S*/gi, ' ')
    // Buang nomor telepon (diawali "+angka" atau "0angka", disusul angka, spasi, kurung, titik, atau strip).
    .replace(/(?:\+\d|\b0\d)[\d\s().-]{6,}\d/g, ' ')
    // Buang tanggal format tahun-bulan-hari.
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    // Buang pecahan atau skor seperti 3/4 atau 4.5/5.
    .replace(/\b\d+(?:[.,]\d+)?\/\d+\b/g, ' ')
    // Buang bulan-tahun seperti 03/2023 atau 3-2023.
    .replace(/\b\d{1,2}[-/]\d{4}\b/g, ' ')
  // Daftar angka metrik yang ditemukan.
  const out: NumberToken[] = []
  // Regex angka: satu atau lebih digit, lalu nol atau lebih kelompok (titik atau koma + digit). Dipakai dengan `exec` dalam loop `while`; `lastIndex` regex bersifat global (flag `g`), jadi tiap pemanggilan `exec` melanjutkan dari kecocokan sebelumnya sampai null.
  const re = /\d+(?:[.,]\d+)*/g
  // Variabel hasil `exec` regex (kecocokan terakhir atau null).
  let m: RegExpExecArray | null
  // Ulangi pencarian angka (`exec` pada regex bertanda `g` melanjutkan dari kecocokan sebelumnya) sampai tidak ada lagi.
  while ((m = re.exec(cleaned)) !== null) {
    // Teks angka yang cocok.
    const raw = m[0]
    // Posisi awalnya di teks bersih.
    const idx = m.index
    // Karakter tepat sebelum angka (string kosong bila di awal).
    const prev = cleaned[idx - 1] ?? ''
    // Sisa teks sesudah angka.
    const rest = cleaned.slice(idx + raw.length)
    // Angka yang menempel di belakang huruf atau garis bawah (mis. "v2", "ES6", "COVID19") bukan metrik.
    if (/[\p{L}_]/u.test(prev)) continue
    // Lewati angka yang didahului tanda hubung yang didahului huruf, seperti "COVID-19" atau "F-16" (itu nama, bukan metrik).
    if (/[-‑–]/.test(prev) && /\p{L}/u.test(cleaned[idx - 2] ?? '')) continue
    // `tail` = sufiks angka (x, k, m, b, jt, rb: "5x", "10k", "2jt"). Bila sesudah angka langsung ada huruf yang BUKAN salah satu sufiks, angka itu dilewati.
    let tail = ''
    // Bila angka langsung diikuti huruf:
    if (/^\p{L}/u.test(rest)) {
      // Cocokkan dengan sufiks metrik yang sah: x, k, m, b, jt, rb (dan tidak diikuti huruf lagi).
      const suffix = rest.match(/^(?:x|k|m|b|jt|rb)(?![\p{L}])/iu)
      // Bukan sufiks yang dikenal (mis. "5abc"): lewati.
      if (!suffix) continue
      // Simpan sufiks (mis. "x" dari "5x") agar ikut tampil.
      tail = suffix[0]
    }
    // Awal baris tempat angka berada. Angka di awal baris yang diikuti ". " atau ") " adalah nomor daftar, bukan metrik.
    const lineStart = cleaned.lastIndexOf('\n', idx - 1) + 1
    // Lewati angka penomoran daftar di awal baris ("1. " atau "2) ").
    if (idx === lineStart && /^[.)]\s/.test(rest)) continue
    // Nilai numerik angka.
    const value = toValue(raw)
    // Lewati bila bukan angka sah.
    if (!Number.isFinite(value)) continue
    // "30-40 %" adalah rentang persen: kedua ujungnya persen.
    // Persen bila teks sesudah angka diawali tanda persen, atau berbentuk rentang "-40 %" (bagian kedua dari "30-40 %").
    const percent = PERCENT_AFTER.test(rest) || /^-\d+(?:[.,]\d+)?\s*(?:%|persen\b|percent\b)/i.test(rest)
    // Bilangan bulat 1950 sampai 2100 yang bukan persen dianggap tahun dan dilewati.
    if (!percent && Number.isInteger(value) && value >= 1950 && value <= 2100) continue
    // Nomor versi atau standar: bila angka didahului kata berawalan huruf kapital ("React 18", "ISO 27001"): lewati bila kata itu singkatan huruf kapital semua (WCAG, ISO), atau sesudah angka tidak ada kata, ada kata sambung, atau ada tanda baca. Jadi "React 18 dan Node" dilewati, tetapi "Meningkatkan 30 pengguna" tetap dihitung.
    if (!percent && !tail) {
      // Nomor versi atau standar ("React 18 dan ...", "WCAG 2.1 AA", "ISO 27001") bukan metrik capaian.
      const prevWord = cleaned.slice(0, idx).match(/([A-Za-z][A-Za-z.+#]*)\s$/)?.[1]
      // Bila kata sebelum angka diawali huruf kapital (nama produk, mis. "React 18"):
      if (prevWord && /^[A-Z]/.test(prevWord)) {
        // Ambil kata sesudah angka (huruf kecil).
        const next = rest.match(/^\s*([^\s,.;:)]+)/)?.[1]?.toLowerCase()
        // Lewati (anggap nomor versi atau standar) bila kata sebelumnya huruf kapital semua (mis. "ISO 27001"), tidak ada kata sesudahnya, kata sesudahnya penghubung ("and", "dan", "with", dan sejenisnya), atau angka diikuti tanda baca.
        if (/^[A-Z]{2,}$/.test(prevWord) || !next || CONNECTORS.has(next) || /^[,.;:)]/.test(rest)) continue
      }
    }
    // Simpan angka: teks aslinya (ditambah `%` bila persen, atau sufiksnya), nilai, dan penanda persen.
    out.push({ raw: raw + (percent ? '%' : tail), value, percent })
  }
  // Kembalikan semua angka metrik.
  return out
}

/**
 * allNumbers: mengumpulkan SEMUA angka dalam teks sumber: himpunan `plain` (semua nilai) dan `percent` (nilai yang diikuti tanda persen). Dipakai sebagai daftar angka yang SAH, sehingga angka yang ada di profil tidak pernah ditandai. Tidak menyaring tahun atau nomor kontak (sumber boleh memuatnya).
 */
function allNumbers(text: string): { plain: Set<number>; percent: Set<number> } {
  // Himpunan semua angka (biasa) di teks.
  const plain = new Set<number>()
  // Himpunan angka yang diikuti penanda persen.
  const percent = new Set<number>()
  // Regex angka sederhana (satu digit atau lebih, boleh dengan pemisah desimal atau ribuan), dengan flag `g`.
  const re = /\d+(?:[.,]\d+)*/g
  // Variabel hasil `exec`.
  let m: RegExpExecArray | null
  // Ulangi untuk setiap angka di teks.
  while ((m = re.exec(text)) !== null) {
    // Nilai numeriknya (`toValue` menangani pemisah ribuan dan koma desimal).
    const v = toValue(m[0])
    // Lewati bila bukan angka sah.
    if (!Number.isFinite(v)) continue
    // Masukkan ke himpunan angka biasa.
    plain.add(v)
    // Bila diikuti penanda persen, masukkan juga ke himpunan persen.
    if (PERCENT_AFTER.test(text.slice(m.index + m[0].length))) percent.add(v)
  }
  // Kembalikan kedua himpunan.
  return { plain, percent }
}

/**
 * MAX_VALUES: jumlah nilai maksimum yang ditampilkan per peringatan (12). Sisanya diwakili tanda "; ...".
 */
const MAX_VALUES = 12

/**
 * makeWarning: membuat satu OutputWarning dari daftar nilai.
 *
 * Parameter: `kind`; `values` nilai bermasalah; `message` fungsi pembuat kalimat dari daftar teks. Nilai kembali: OutputWarning, atau `null` bila tidak ada nilai (pemanggil `push` hanya yang tidak null).
 *
 * Langkah kerja: pangkas, buang kosong, buang duplikat (Set); `count` = jumlah unik; `values` = 12 pertama; pesan memuat 12 pertama dipisah "; " dan "; ..." bila lebih.
 */
function makeWarning(kind: WarningKind, values: string[], message: (list: string) => string): OutputWarning | null {
  // Larik nilai unik: pangkas, buang kosong, `Set` membuang duplikat.
  const uniq = [...new Set(values.map((v) => v.trim()).filter(Boolean))]
  // Tidak ada nilai: tidak ada peringatan, kembalikan null.
  if (uniq.length === 0) return null
  // Kembalikan peringatan: jenis, maksimal 12 nilai pertama, jumlah semua nilai berbeda, dan pesan yang memuat daftar (diakhiri "; ..." bila lebih dari 12).
  return { kind, values: uniq.slice(0, MAX_VALUES), count: uniq.length, message: message(uniq.slice(0, MAX_VALUES).join('; ') + (uniq.length > MAX_VALUES ? '; ...' : '')) }
}

/**
 * NONE_ITEM_RE: pengenal butir "tidak ada" ("None", "N/A", "not provided", "tidak ada", "-"), supaya butir seperti itu pada seksi Proyek atau Sertifikasi tidak dianggap nama proyek.
 */
const NONE_ITEM_RE = /^(?:none|n\/a|not (?:provided|specified|available)|tidak (?:ada|tersedia|disebutkan|diberikan)|-+)\.?$/i

/**
 * listItems: mengambil butir dari baris-baris sebuah seksi: buang awalan bullet atau nomor ("- ", "• ", "1. ", "1) "), buang penebalan `**`, `trim()`, dan buang baris kosong atau butir "tidak ada".
 */
function listItems(lines: string[]): string[] {
  // Mulai dari larik baris.
  return lines
    // Tiap baris: buang awalan butir (`-`, bullet, bintang, atau nomor "1." atau "1)"), buang penanda tebal `**`, lalu pangkas.
    .map((l) => l.replace(/^\s*(?:[-•*·▪]|\d+[.)])\s+/, '').replace(/\*\*/g, '').trim())
    // Buang baris kosong dan baris "tidak ada" (none, n/a, tidak ada, strip saja).
    .filter((l) => l && !NONE_ITEM_RE.test(l))
}

/**
 * itemName: mengambil NAMA dari satu butir: bagian sebelum titik dua pertama, atau bila tidak ada titik dua, bagian sebelum pemisah " - " atau " | "; lalu buang keterangan dalam kurung di ujung. Mis. "Portal Karier: membangun ..." menjadi "Portal Karier".
 */
function itemName(item: string): string {
  // Posisi titik dua pertama di butir.
  const colon = item.indexOf(':')
  // Nama = bagian sebelum titik dua; bila tak ada, bagian sebelum pemisah strip atau tanda `|`.
  let name = colon > 0 ? item.slice(0, colon) : item.split(/\s[–—-]\s|\s\|\s/)[0]
  // Buang keterangan dalam kurung di akhir nama lalu pangkas.
  name = name.replace(/\s*\([^)]*\)\s*$/, '').trim()
  // Kembalikan nama butir.
  return name
}

/**
 * checkGrounding: membandingkan keluaran dengan fakta sumber, menghasilkan PERINGATAN (bukan penolakan).
 *
 * Parameter: `output` teks keluaran; `source` GroundingSource atau teks biasa; `opts.sections` periksa seksi CV (proyek, sertifikasi, perusahaan, institusi), `opts.checkEntities` periksa nama entitas di surat, `opts.allowedContext` teks tambahan yang sah (mis. konteks lowongan). `sections: false` dipakai untuk surat lamaran (hanya angka dan persen, plus entitas bila diminta).
 * Nilai kembali: daftar OutputWarning.
 *
 * Langkah kerja: (1) angka persen dan angka biasa di keluaran yang tidak ada di sumber; (2) bila `checkEntities`: calon nama entitas (`entityCandidates`) yang tidak ada di sumber, nama perusahaan atau institusi, atau konteks; cukup kata pertama yang cocok ("Datadog Indonesia" lolos bila "Datadog" ada); (3) bila `sections`: butir Proyek dan Sertifikasi yang tidak ada di sumber, judul pengalaman "Peran | Perusahaan | ..." yang perusahaannya tidak ada di riwayat kerja, dan institusi pendidikan yang tidak ada di data pendidikan.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: seluruhnya peringatan; pengguna tetap bisa mengirim. Mengetatkannya (mis. mengubahnya jadi penolakan) membuat rantai model menolak CV yang hanya berbeda di satu angka.
 */
/**
 * Bandingkan keluaran dengan fakta sumber. Hasilnya peringatan (bukan penolakan): angka dan persen yang tidak ada
 * di profil, serta pada CV juga proyek, sertifikasi, perusahaan, dan institusi yang tidak ada di profil.
 * `sections: false` dipakai untuk surat lamaran (hanya angka dan persen).
 */
export function checkGrounding(output: string, source: GroundingSource | string, opts: { sections?: boolean; checkEntities?: boolean; allowedContext?: string } = {}): OutputWarning[] {
  // Sumber boleh berupa teks biasa; bila string, dibungkus menjadi objek `{ text }`.
  const src: GroundingSource = typeof source === 'string' ? { text: source } : source
  // Daftar peringatan hasil.
  const warnings: OutputWarning[] = []
  // Pembantu: menambahkan peringatan hanya bila tidak null (`makeWarning` mengembalikan null bila tidak ada nilai).
  const push = (w: OutputWarning | null) => { if (w) warnings.push(w) }
  // Himpunan angka sah dari sumber (semua angka, dan angka berpersen).
  const { plain, percent } = allNumbers(src.text)
  // Angka turunan yang sah (lama kerja dan sejenisnya) ditambahkan ke himpunan angka yang boleh muncul.
  for (const n of src.extraNumbers ?? []) plain.add(n)

  // Angka metrik di keluaran. Dua pemeriksaan: persen yang tidak ada di himpunan persen sumber; angka biasa yang tidak ada di himpunan angka sumber.
  const tokens = extractMetricNumbers(output)
  // Peringatan persen: ambil angka berpersen di keluaran yang nilainya tidak ada di himpunan persen sumber, lalu bentuk peringatannya (null bila tidak ada).
  push(makeWarning('unsupported_percentage', tokens.filter((t) => t.percent && !percent.has(t.value)).map((t) => t.raw),
    // Pesan untuk pengguna: angka persen ini tidak ada di profil; hapus atau ganti sebelum mengirim.
    (l) => `Angka persen ini tidak ada di profilmu: ${l}. Hapus atau ganti dengan angka yang benar sebelum mengirim.`))
  // Peringatan angka biasa: angka non-persen di keluaran yang tidak ada di himpunan angka sumber.
  push(makeWarning('unsupported_number', tokens.filter((t) => !t.percent && !plain.has(t.value)).map((t) => t.raw),
    // Pesan untuk pengguna: angka tidak ditemukan di profil; periksa kebenarannya.
    (l) => `Angka ini tidak ditemukan di profilmu: ${l}. Periksa kebenarannya sebelum mengirim.`))

  // Pemeriksaan entitas (surat): daftar nama yang sah = teks sumber + perusahaan + institusi + konteks tambahan, semuanya dinormalkan.
  if (opts.checkEntities) {
    // Bahan "yang diperbolehkan" untuk pemeriksaan entitas, dinormalkan: teks sumber...
    const allowNorm = normalizeForMatch([
      // teks sumber,
      src.text,
      // daftar perusahaan,
      ...(src.employers ?? []),
      // daftar institusi,
      ...(src.institutions ?? []),
      // dan konteks tambahan dari pemanggil; semuanya digabung spasi lalu dinormalkan.
      opts.allowedContext ?? '',
    ].join(' ')) // gabung semua bahan dengan spasi lalu normalkan (hasil: teks yang diperbolehkan muncul di keluaran)
    // Cukup kata pertama yang cocok ("Datadog Indonesia" lolos bila "Datadog" ada di profil atau konteks lowongan).
    // Entitas tidak berdasar: calon nama yang frasa utuhnya tidak ada di daftar sah DAN kata pertamanya (minimal 3 huruf) juga tidak ada di sana.
    const unsupported = entityCandidates(output).filter((name) => {
      // Bila nama ada di bahan yang diperbolehkan, aman (bukan peringatan).
      if (containsPhrase(allowNorm, name)) return false
      // Ambil kata pertama nama ("Datadog Indonesia" menjadi "Datadog").
      const first = name.split(/\s+/)[0] ?? ''
      // Aman juga bila kata pertama (minimal 3 karakter) ada di bahan; selain itu nama dianggap tidak didukung.
      return !(normalizeForMatch(first).length >= 3 && containsPhrase(allowNorm, first))
    })
    // Peringatan entitas: tampilkan nama-nama yang tidak didukung.
    push(makeWarning('unsupported_entity', unsupported,
      // Pesan: perusahaan, proyek, atau sertifikasi ini tidak ada di profil; hapus bila bukan milikmu.
      (l) => `Perusahaan, proyek, atau sertifikasi ini tidak ada di profilmu: ${l}. Hapus bila bukan milikmu.`))
  }

  // Pemeriksaan seksi CV (hanya bila diminta): proyek, sertifikasi, perusahaan, institusi.
  if (opts.sections) {
    // Sumber fakta dinormalkan untuk pencocokan.
    const srcNorm = normalizeForMatch(src.text)
    // Urai keluaran CV menjadi seksi.
    const sections = parseCvSections(output)
    // `candidates(names, phrase)`: apakah `phrase` cocok (dua arah: frasa memuat nama, atau nama memuat frasa) dengan salah satu nama di daftar.
    const candidates = (names: string[] | undefined, phrase: string) =>
      // Benar bila frasa memuat salah satu nama, atau salah satu nama memuat frasa (dinormalkan dulu).
      (names ?? []).some((n) => containsPhrase(normalizeForMatch(phrase), n) || containsPhrase(normalizeForMatch(n), phrase))

    // Butir proyek atau sertifikasi yang namanya (atau seluruh butirnya) tidak ada di teks sumber ternormalisasi. Parameter `key` bertipe gabungan literal 'projects' | 'certifications', sehingga salah ketik ketahuan saat kompilasi.
    const unsupported = (key: 'projects' | 'certifications') =>
      // Ambil butir seksi (kosong bila seksinya tidak ada), lalu saring...
      listItems(sections.get(key) ?? []).filter((item) => {
        // Nama butir.
        const name = itemName(item)
        // ...butir yang tidak didukung: nama dan teks lengkap butir sama-sama tidak ada di sumber.
        return !(containsPhrase(srcNorm, name) || containsPhrase(srcNorm, item))
      // Ambil nama butir yang tidak didukung.
      }).map(itemName)
    // Peringatan proyek tidak didukung.
    push(makeWarning('unsupported_project', unsupported('projects'),
      // Pesan: proyek ini tidak ada di profil; hapus bila bukan pengalamanmu.
      (l) => `Proyek ini tidak ada di profilmu: ${l}. Hapus bila bukan pengalamanmu.`))
    // Peringatan sertifikasi tidak didukung.
    push(makeWarning('unsupported_certification', unsupported('certifications'),
      // Pesan: sertifikasi atau penghargaan ini tidak ada di profil; hapus bila bukan milikmu.
      (l) => `Sertifikasi atau penghargaan ini tidak ada di profilmu: ${l}. Hapus bila bukan milikmu.`))

    // Judul pengalaman berbentuk "Peran | Perusahaan | Kota | Tanggal" (atau urutan terbalik). Bila daftar
    // perusahaan sumber ada, hanya daftar itu yang dipakai (nama peran bisa kebetulan ada di teks sumber).
    const employers: string[] = []
    // Bila daftar perusahaan sumber ada, hanya daftar itu yang dipakai untuk memeriksa judul pengalaman (nama peran bisa kebetulan ada di teks sumber). Bila tidak ada, dicocokkan ke seluruh teks sumber.
    const known = src.employers && src.employers.length > 0 ? src.employers : null
    // Telusuri baris di seksi pengalaman.
    for (const line of sections.get('experience') ?? []) {
      // Pisahkan baris judul pengalaman dengan `|` (format "Peran | Perusahaan | Periode"), buang penanda tebal, dan pangkas tiap kolom.
      const fields = line.replace(/\*\*/g, '').split('|').map((f) => f.trim())
      // Lewati bila kolom kurang dari tiga (bukan baris judul).
      if (fields.length < 3) continue
      // `ok` bila salah satu dari dua kolom pertama dikenal: ada di daftar perusahaan sumber (`candidates`) bila daftar ada, kalau tidak ada di teks sumber.
      const ok = fields.slice(0, 2).some((f) => f && (known ? candidates(known, f) : containsPhrase(srcNorm, f)))
      // Tidak dikenal: kolom kedua dicatat sebagai perusahaan yang tidak didukung.
      if (!ok) employers.push(fields[1])
    }
    // Peringatan perusahaan tidak didukung.
    push(makeWarning('unsupported_employer', employers,
      // Pesan: perusahaan ini tidak ada di riwayat kerja; perbaiki atau hapus.
      (l) => `Perusahaan ini tidak ada di riwayat kerjamu: ${l}. Perbaiki atau hapus.`))

    // Daftar institusi tidak didukung.
    const institutions: string[] = []
    // Regex kata institusi pendidikan: universitas, university, institut, institute, politeknik, polytechnic, sekolah tinggi, akademi, college, school.
    const INSTITUTION_RE = /(?:universitas|university|institut|institute|politeknik|polytechnic|sekolah tinggi|akademi|college|school)/i
    // Telusuri baris di seksi pendidikan.
    for (const line of sections.get('education') ?? []) {
      // Pisahkan kolom dengan `|` dan pangkas.
      const fields = line.replace(/\*\*/g, '').split('|').map((f) => f.trim())
      // Lewati bila kolom kurang dari dua.
      if (fields.length < 2) continue
      // Cari kolom yang berisi kata institusi (universitas, institut, college, dan sebagainya).
      const inst = fields.find((f) => INSTITUTION_RE.test(f))
      // Bila ada, tidak ada di teks sumber, dan tidak ada di daftar institusi sumber, catat sebagai tidak didukung.
      if (inst && !containsPhrase(srcNorm, inst) && !candidates(src.institutions, inst)) institutions.push(inst)
    }
    // Peringatan institusi tidak didukung.
    push(makeWarning('unsupported_institution', institutions,
      // Pesan: institusi ini tidak ada di data pendidikan; perbaiki atau hapus.
      (l) => `Institusi ini tidak ada di data pendidikanmu: ${l}. Perbaiki atau hapus.`))
  }
  // Kembalikan semua peringatan.
  return warnings
}

/**
 * formatWarningsText: menyusun peringatan menjadi catatan pendek bergaya "Periksa sebelum dikirim:" diikuti butir "- ..." (dipakai untuk kolom `ai_notes` dan pesan di antarmuka). String kosong bila tidak ada peringatan.
 */
/** Susun peringatan menjadi teks catatan pendek (dipakai untuk kolom ai_notes dan pesan di antarmuka). */
export function formatWarningsText(warnings: OutputWarning[]): string {
  // Tidak ada peringatan: teks kosong.
  if (warnings.length === 0) return ''
  // Judul "Periksa sebelum dikirim:" lalu satu butir "- pesan" per baris.
  return `Periksa sebelum dikirim:\n${warnings.map((w) => `- ${w.message}`).join('\n')}`
}

// ───────────────────────────────────────────────────────────── penerimaan keluaran (dipakai rantai model)

/**
 * acceptCv: memutuskan menerima atau menolak jawaban model untuk CV.
 *
 * Langkah: bersihkan (`sanitizeCv`), validasi (`validateCv`); tidak valid: `{ ok: false, reasons }` sehingga rantai model mencoba model berikutnya; valid: `{ ok: true, text, warnings, repaired }`.
 */
/** Terima atau tolak jawaban model untuk CV. Penolakan membuat rantai model mencoba model berikutnya. */
export function acceptCv(raw: string, opts: ValidateCvOptions = {}): AcceptOutcome {
  // Bersihkan jawaban model (`sanitizeCv`).
  const s = sanitizeCv(raw)
  // Validasi hasil bersihnya (`validateCv`).
  const v = validateCv(s.text, opts)
  // Gagal validasi: tolak dengan alasan; tidak ada teks cadangan untuk CV.
  if (!v.valid) return { ok: false, reasons: v.reasons }
  // Lolos: kembalikan teks bersih, peringatan, dan daftar perbaikan.
  return { ok: true, text: s.text, warnings: v.warnings, repaired: s.repaired }
}

/**
 * acceptCoverLetter: memutuskan menerima atau menolak jawaban model untuk surat lamaran.
 *
 * Langkah: bersihkan (`sanitizeLetter`), validasi (`validateCoverLetter`); tidak valid: ditolak dengan alasannya. Valid tetapi ada peringatan `language_mismatch`: ditolak dengan alasan 'language_mismatch' DAN `fallbackText` (teks yang bagus tetapi berbahasa lain, boleh dipakai bila tidak ada model lain yang lebih baik). Selain itu diterima.
 *
 * Kalau diubah: tanpa `fallbackText`, surat berbahasa salah dari satu-satunya model yang menjawab akan dibuang dan pengguna tidak mendapat apa-apa.
 */
export function acceptCoverLetter(raw: string, opts: ValidateLetterOptions = {}): AcceptOutcome {
  // Bersihkan jawaban model (`sanitizeLetter`).
  const s = sanitizeLetter(raw)
  // Validasi hasil bersihnya (`validateCoverLetter`).
  const v = validateCoverLetter(s.text, opts)
  // Gagal validasi keras: tolak dengan alasan.
  if (!v.valid) return { ok: false, reasons: v.reasons }
  // Bila hanya ada peringatan bahasa tidak sesuai...
  if (v.warnings.some((w) => w.kind === 'language_mismatch')) {
    // ...tolak sebagai kegagalan lunak: sertakan `fallbackText` supaya pemanggil boleh memakai teks ini bila tidak ada model lain yang lebih baik.
    return { ok: false, reasons: ['language_mismatch'], fallbackText: s.text }
  }
  // Lolos: kembalikan teks bersih, peringatan, dan daftar perbaikan.
  return { ok: true, text: s.text, warnings: v.warnings, repaired: s.repaired }
}

/**
 * SCORE_KEYS: nama lima skor laporan penilaian CV (OVERALL_SCORE, ATS_COMPATIBILITY_SCORE, KEYWORD_MATCH_SCORE, CONTENT_QUALITY_SCORE, FORMATTING_SCORE).
 */
const SCORE_KEYS = ['OVERALL_SCORE', 'ATS_COMPATIBILITY_SCORE', 'KEYWORD_MATCH_SCORE', 'CONTENT_QUALITY_SCORE', 'FORMATTING_SCORE']

/**
 * acceptEvaluation: memutuskan menerima atau menolak laporan penilaian CV dari model.
 *
 * Laporan sah bila skor keseluruhan (OVERALL_SCORE) dan sedikitnya tiga skor lain terbaca (total >= 4 dari lima). Pola tiap skor: `NAMA\s*:\s*\[?\d+` (nama, titik dua, kurung siku opsional, angka). Penalaran dibuang dulu lewat `stripReasoning`. Gagal: alasan 'empty' atau 'evaluation_unparseable'.
 */
/** Laporan penilaian CV dianggap sah bila skor keseluruhan dan sedikitnya tiga skor lain terbaca. */
export function acceptEvaluation(raw: string): AcceptOutcome {
  // Buang penalaran model dari laporan penilaian.
  const r = stripReasoning(raw)
  // Kosong: tolak (`empty`).
  if (!r.text) return { ok: false, reasons: ['empty'] }
  // Cari tiap kunci skor (mis. `OVERALL_SCORE: 85`) di teks lewat regex dinamis (kunci + titik dua + kurung siku opsional + angka).
  const found = SCORE_KEYS.filter((k) => new RegExp(`${k}\\s*:\\s*\\[?\\d+`, 'i').test(r.text))
  // Tolak bila skor keseluruhan tidak ada atau yang ditemukan kurang dari empat dari lima kunci (`evaluation_unparseable`).
  if (!found.includes('OVERALL_SCORE') || found.length < 4) return { ok: false, reasons: ['evaluation_unparseable'] }
  // Lolos: kembalikan teks (peringatan kosong, dan catat bila penalaran dibuang).
  return { ok: true, text: r.text, warnings: [], repaired: r.removed ? ['reasoning_removed'] : [] }
}
