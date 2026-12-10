/**
 * services/ai-output-guard.ts: "satpam" untuk keluaran model AI (CV, surat lamaran, laporan penilaian CV).
 *
 * PERAN FILE
 * Model bahasa gratis sering menjawab dengan sampah: rantai pikir (<think>...), kalimat pengantar ("Here is the CV:"),
 * huruf Cina/Arab yang menyusup di tengah kalimat, placeholder seperti [Your Name], serta angka, proyek, atau perusahaan
 * karangan. File ini menangani semuanya dalam empat kelompok fungsi, lalu menggabungkannya menjadi tiga fungsi
 * "terima atau tolak" (acceptCv, acceptCoverLetter, acceptEvaluation):
 * 1. Pembersih: stripReasoning, stripCodeFence, stripPreamble, stripMarkdownEmphasis, sanitizeCv, sanitizeLetter.
 *    Membuang sampah tanpa mengubah isi yang benar.
 * 2. Pendeteksi dan validator: looksLikeReasoning, findStrayScripts, validateCv, validateCoverLetter.
 *    Menolak keluaran yang tidak layak pakai (kosong, penalaran bocor, huruf asing, placeholder, seksi hilang, terlalu pendek).
 * 3. Pemeriksa dasar fakta (grounding): buildGroundingSource dan checkGrounding. Membandingkan angka, proyek, sertifikasi,
 *    perusahaan, dan institusi di keluaran dengan profil pengguna. Hasilnya PERINGATAN (OutputWarning), bukan penolakan.
 * 4. Pemilih bahasa: detectLanguage, selectLanguage, languageInstruction. Memutuskan dokumen ditulis Indonesia atau Inggris.
 *
 * Berkas ini TypeScript murni: tidak ada import, tidak memakai API Node, Deno, atau browser. Itu disengaja supaya isi
 * yang sama bisa dipakai di tiga tempat (lihat di bawah). Semua fungsi murni (tanpa efek samping, tanpa akses jaringan
 * atau database), sehingga mudah diuji dengan node:test.
 *
 * POSISI DI ALUR APPLIFY
 * - services/ai-pipeline.service.ts memakai file ini langsung: acceptCv, acceptCoverLetter, acceptEvaluation (sebagai
 *   parameter `accept` rantai model), validateCv, validateCoverLetter, sanitizeCv, buildGroundingSource, checkGrounding,
 *   selectLanguage, languageInstruction, GROUNDING_RULES, detectLanguage, looksLikeReasoning, stripReasoning.
 *   Rute yang akhirnya memakainya: api/routes/ai.ts (POST /api/ai/cover-letter, /answer, /extract-skills, /analyze-match,
 *   /cv, /cv/evaluate) dan api/routes/approval.ts (POST /api/approvals/:id/regenerate) lewat ai-pipeline.service.ts.
 * - services/approval-regenerate.service.ts memakai sanitizeLetter dan checkGrounding; dipakai api/routes/approval.ts
 *   (POST /api/approvals/:id/regenerate).
 * - services/json-output.ts memakai stripReasoning, stripCodeFence, dan tipe AcceptOutcome. json-output.ts dipanggil
 *   lewat aiPipelineService.completeJson oleh rute impor LinkedIn (api/routes/profile-import.ts), parse lowongan di luar
 *   portal (api/routes/jobs.ts), rencana isi formulir dan klasifikasi submit (api/routes/extension.ts).
 * - services/extension-planner.ts memakai stripReasoning dan stripCodeFence; dipakai api/routes/extension.ts
 *   (POST /api/extension/plan-form).
 * - Salinan identik byte-demi-byte ada di applify-smart-job-applications/supabase/functions/_shared/output-guard.ts,
 *   dipakai Edge Function generate-application dan _shared/chat-chain.ts (jalur Deno di frontend). Worker dan ekstensi
 *   tidak mengimpor file ini.
 * - Tes: tests/ai-output-guard.test.ts (termasuk tes yang memeriksa dua salinan identik), tests/profile-context.test.ts,
 *   tests/prompt-isolation.test.ts, tests/ai-pipeline-guard.test.ts.
 * PERHATIAN: karena tes membandingkan isi dua salinan secara persis, setiap perubahan pada file ini (termasuk menambah
 * komentar) harus disalin ke supabase/functions/_shared/output-guard.ts, kalau tidak tes "dua salinan identik" gagal.
 *
 * ANALOGI LARAVEL
 * Gabungan Form Request validation (validateCv/validateCoverLetter menolak input yang cacat) dan middleware pembersih
 * seperti TrimStrings (sanitizeCv/sanitizeLetter). checkGrounding mirip aturan validasi kustom yang hanya menambahkan
 * "warning" ke respons, tidak membatalkan request. Bedanya, yang divalidasi adalah jawaban AI, bukan input pengguna.
 *
 * DAFTAR ISI
 * - Tipe: OutputLanguage, ReasonCode, WarningKind, OutputWarning, ValidationResult, AcceptOutcome, Sanitized.
 * - Pembersih: stripReasoning, stripCodeFence, stripPreamble, stripMarkdownEmphasis, collapseBlankLines, sanitizeCv, sanitizeLetter.
 * - Deteksi cacat: looksLikeReasoning, findStrayScripts, PLACEHOLDER_RE, wordCount.
 * - Bahasa: detectLanguage, normalizeLanguageName, selectLanguage, languageName, languageInstruction, GROUNDING_RULES.
 * - Struktur CV: SECTION_PATTERNS, LOOSE_PATTERNS, headingKey, parseCvSections.
 * - Validator: validateCv, validateCoverLetter.
 * - Dasar fakta: buildGroundingSource, entityCandidates, extractMetricNumbers, checkGrounding, formatWarningsText.
 * - Penerimaan: acceptCv, acceptCoverLetter, acceptEvaluation.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa keluaran AI tidak diperiksa dengan meminta AI lain menilainya? Karena aturan berbasis kode itu murah, cepat,
 *    deterministik, dan bisa diuji ulang (tests/ai-output-guard.test.ts). Model yang sama bisa berhalusinasi saat menilai.
 * 2. Kenapa angka dan perusahaan karangan hanya menjadi peringatan, bukan penolakan? Pemeriksaan itu heuristik (regex),
 *    jadi bisa salah menandai. Kalau ditolak, pengguna tidak mendapat dokumen sama sekali. Dengan peringatan, pengguna
 *    tetap memutuskan di halaman /approvals. Cacat yang jelas (kosong, rantai pikir, placeholder) ditolak.
 * 3. Apa yang terjadi bila semua model gagal lolos validator? acceptX mengembalikan { ok: false }, rantai model di
 *    ai-pipeline.service.ts lanjut ke model berikutnya. Bila semua ditolak, pipeline melempar OutputRejectedError (HTTP 502)
 *    dan tidak ada yang disimpan. Kegagalan "lunak" (bahasa tidak sesuai) membawa fallbackText yang boleh dipakai bila
 *    tidak ada model yang lebih baik.
 * 4. Kenapa file ini tidak punya import? Supaya satu file yang sama jalan di backend (Node) dan Edge Function (Deno)
 *    tanpa penyesuaian modul. Konsekuensinya salinan harus dijaga identik.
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
 * Bahasa keluaran dokumen: 'id' = Bahasa Indonesia, 'en' = Inggris. Hanya dua nilai ini yang didukung. Union type
 * (tipe gabungan nilai literal) di TypeScript mirip enum: nilai selain dua itu ditolak saat kompilasi.
 */
export type OutputLanguage = 'id' | 'en'

/**
 * Kode alasan penolakan keluaran model (dipakai di ValidationResult.reasons dan AcceptOutcome.reasons):
 * - empty: kosong setelah dibersihkan.
 * - reasoning_leak: berisi rantai pikir model.
 * - stray_script: ada huruf non-Latin yang menyusup.
 * - placeholder: ada isian belum diganti seperti [Your Name] atau {{name}}.
 * - missing_sections: CV kehilangan seksi wajib (Ringkasan, Pengalaman, Pendidikan, Keterampilan).
 * - too_short / too_long: jumlah kata di luar batas.
 * - not_a_letter: surat berbentuk JSON, daftar bertajuk markdown, atau kurang dari tiga kalimat.
 * Kode lain yang ditulis pipeline di luar tipe ini (misalnya 'language_mismatch', 'evaluation_unparseable') bertipe string
 * biasa di AcceptOutcome.reasons.
 */
export type ReasonCode =
  | 'empty'
  | 'reasoning_leak'
  | 'stray_script'
  | 'placeholder'
  | 'missing_sections'
  | 'too_short'
  | 'too_long'
  | 'not_a_letter'

/**
 * Jenis peringatan lunak. Semua berawalan unsupported_ berarti "tidak ada di profil pengguna": persentase, angka,
 * proyek, sertifikasi, perusahaan (employer), institusi pendidikan, atau entitas umum yang disebut di surat.
 * language_mismatch = bahasa surat tidak sama dengan yang diminta.
 */
export type WarningKind =
  | 'unsupported_percentage'
  | 'unsupported_number'
  | 'unsupported_project'
  | 'unsupported_certification'
  | 'unsupported_employer'
  | 'unsupported_institution'
  | 'unsupported_entity'
  | 'language_mismatch'

/**
 * OutputWarning = satu peringatan yang ikut dikembalikan ke antarmuka (api/routes/ai.ts mengirimnya sebagai `warnings`).
 * Dibuat oleh makeWarning (dasar fakta) atau validateCoverLetter (bahasa). Bukan galat: dokumen tetap tersimpan.
 */
/** Peringatan lunak: keluaran tetap bisa dipakai, tetapi pengguna harus memeriksanya sebelum mengirim. */
export interface OutputWarning {
  kind: WarningKind
  /** Nilai yang ditandai (maksimal 12, tanpa duplikat). */
  values: string[]
  /** Jumlah nilai berbeda yang ditandai (bisa lebih besar dari values.length). */
  count: number
  /** Kalimat siap tampil di antarmuka (Bahasa Indonesia). */
  message: string
}

/**
 * Hasil validateCv atau validateCoverLetter.
 * - valid: true bila `reasons` kosong.
 * - reasons: kode alasan penolakan (lihat ReasonCode).
 * - details: kalimat penjelasan untuk log atau debugging (Bahasa Indonesia).
 * - warnings: peringatan lunak (hanya terisi oleh validateCoverLetter untuk bahasa).
 * - wordCount: jumlah kata teks yang diperiksa.
 */
export interface ValidationResult {
  valid: boolean
  reasons: ReasonCode[]
  details: string[]
  warnings: OutputWarning[]
  wordCount: number
}

/**
 * Hasil keputusan "terima atau tolak" untuk satu jawaban model. Discriminated union: field `ok` membedakan bentuknya,
 * sehingga pemeriksa tipe TypeScript tahu `text` hanya ada bila ok === true dan `reasons` hanya bila ok === false.
 * - ok: true  -> `text` bersih dan siap pakai, `warnings` peringatan lunak, `repaired` daftar perbaikan yang dilakukan.
 * - ok: false -> `reasons` alasan penolakan; `fallbackText` (opsional) = teks yang boleh dipakai sebagai cadangan.
 * Rantai model di ai-pipeline.service.ts (method `vet`) membaca hasil ini: ditolak berarti coba model berikutnya.
 */
export type AcceptOutcome =
  | { ok: true; text: string; warnings: OutputWarning[]; repaired: string[] }
  // fallbackText ada bila kegagalan hanya "lunak" (misalnya bahasa tidak sesuai): teks itu boleh dipakai
  // bila tidak ada model lain yang menghasilkan keluaran lebih baik.
  | { ok: false; reasons: string[]; fallbackText?: string }

// ───────────────────────────────────────────────────────────── pembersih

/**
 * Nama tag yang dipakai berbagai model untuk membungkus rantai pikirnya. Dipakai sebagai bagian pola regex (tanda `|` =
 * "atau"), jadi ditulis sebagai satu string dan disisipkan lewat `${REASONING_TAGS}` pada tiga regex di bawah.
 */
const REASONING_TAGS = 'think|thinking|thought|reasoning|scratchpad'
/**
 * Regex untuk satu blok penalaran lengkap, contoh `<think> ...apa saja... </think>`:
 * - `<(think|thinking|...)` tanda buka dan nama tag ditangkap sebagai grup 1;
 * - `\b` batas kata, supaya `<thinkingabc>` tidak ikut cocok sebagai `<think`;
 * - `[^>]*>` atribut tag (jika ada) sampai tanda tutup `>`;
 * - `[\s\S]*?` isi apa saja termasuk baris baru, versi "malas" (lazy) = sesingkat mungkin, supaya dua blok terpisah tidak
 *   tertelan jadi satu;
 * - `</\1\s*>` tanda tutup dengan nama yang SAMA dengan grup 1 (backreference `\1`).
 * Flag `g` = semua kemunculan, `i` = tidak peduli huruf besar-kecil. Dibuat dengan `new RegExp(string)` karena memuat
 * variabel, sehingga setiap backslash ditulis dua kali (`\\b`, `\\s`).
 */
const BLOCK_RE = new RegExp(`<(${REASONING_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'gi')
/**
 * Regex tanda TUTUP penalaran saja (`</think>` dan sejenisnya), tanpa isi. Dipakai mencari tag tutup "yatim" tanpa tag buka.
 */
const CLOSE_RE = new RegExp(`</(?:${REASONING_TAGS})\\s*>`, 'gi')
/**
 * Regex tanda BUKA penalaran saja (`<think>` dan sejenisnya). Tanpa flag `g` karena dipakai dengan `exec` untuk mencari
 * kemunculan pertama.
 */
const OPEN_RE = new RegExp(`<(?:${REASONING_TAGS})\\b[^>]*>`, 'i')

/**
 * stripReasoning: membuang rantai pikir dari jawaban mentah model.
 *
 * Parameter: `raw` = jawaban mentah (boleh null/undefined; diubah ke string dengan `String(raw ?? '')`).
 * Nilai kembali: { text: teks setelah dibersihkan, removed: true bila ada yang dibuang }.
 *
 * Langkah kerja:
 * 1. Samakan akhir baris (CRLF atau CR menjadi \n) dan trim. Hasilnya disimpan sebagai `original` untuk pembanding.
 * 2. Format kanal gpt-oss (`<|channel|>final<|message|>jawaban`): ambil hanya teks sesudah penanda `final`.
 * 3. Hapus blok `<think>...</think>` lengkap. Diulang sampai 5 kali karena menghapus satu blok bisa menyatukan potongan
 *    di sekitarnya menjadi blok baru; berhenti lebih awal bila tidak ada lagi yang berubah.
 * 4. Bila masih ada tag TUTUP yatim (model lupa membuka tag), buang semuanya dari awal sampai tag tutup TERAKHIR.
 * 5. Bila masih ada tag BUKA tanpa penutup (keluaran terpotong di tengah berpikir), buang dari tag itu sampai akhir.
 *    Yang tersisa bisa kosong: artinya tidak ada jawaban sama sekali.
 * 6. Buang token khusus `<|...|>` yang tersisa lalu trim.
 *
 * Kasus tepi: input bukan string aman dari galat; hasil bisa string kosong. `removed` dihitung dengan membandingkan hasil
 * akhir dengan `original`, jadi bernilai true tepat saat ada bagian yang dibuang.
 * Efek samping: tidak ada (fungsi murni).
 * Kalau diubah: tanpa langkah 5, CV yang terpotong di tengah `<think>` tersimpan lengkap dengan penalarannya. Tanpa langkah 4,
 * penalaran model yang lupa tag buka ikut menjadi isi CV. Batas 5 putaran mencegah loop tak berujung; menaikkannya hanya
 * perlu bila ada blok bersarang yang sangat dalam.
 */
/**
 * Buang rantai pikir yang dibungkus tag: blok `<think>...</think>`, awalan `<think>` tanpa penutup (keluaran
 * terpotong di tengah penalaran, jadi tidak ada jawaban yang tersisa), dan teks sebelum `</think>` yatim
 * (model lupa membuka tag). Format kanal gpt-oss (`<|channel|>final<|message|>`) juga ditangani.
 */
export function stripReasoning(raw: string): { text: string; removed: boolean } {
  // Normalisasi awal: `String(raw ?? '')` aman untuk null/undefined (`??` = pakai '' bila kiri null atau undefined).
  // `replace(/\r\n?/g, '\n')`: `\r` diikuti `\n` opsional (`?`) menjadi satu `\n`, jadi CRLF Windows dan CR lama sama-sama jadi `\n`.
  const original = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  let s = original

  // Cari format kanal gpt-oss: `<|channel|>` lalu kata `final`, lalu `<|message|>`, lalu SEMUA sisa teks (`[\s\S]*` sampai akhir `$`).
  // `\s*` di antara bagian memberi toleransi spasi. Bila cocok, hanya grup 1 (jawaban akhir) yang dipakai; bagian analisis
  // sebelumnya dibuang.
  const final = s.match(/<\|channel\|>\s*final\s*<\|message\|>([\s\S]*)$/i)
  if (final) s = final[1]

  // Hapus blok penalaran berulang (maksimal 5 putaran). Dihentikan lebih awal bila satu putaran tidak mengubah apa pun.
  for (let i = 0; i < 5; i++) {
    const next = s.replace(BLOCK_RE, '')
    if (next === s) break
    s = next
  }
  // `[...s.matchAll(CLOSE_RE)]` = semua kemunculan tag tutup (spread dari iterator menjadi array). `matchAll` mensyaratkan
  // regex berflag `g`, dan CLOSE_RE memang berflag `g`.
  const closes = [...s.matchAll(CLOSE_RE)]
  if (closes.length > 0) {
    // Ambil tag tutup terakhir; `last.index ?? 0` aman bila `index` tidak terisi, dan `last[0].length` = panjang teks tag itu.
    // Potongan `s.slice(...)` di bawah membuang semuanya sampai akhir tag tersebut.
    const last = closes[closes.length - 1]
    s = s.slice((last.index ?? 0) + last[0].length)
  }
  // Tag buka yang masih tersisa berarti tidak punya penutup (kalau punya, sudah dihapus oleh BLOCK_RE). Teks dipotong tepat
  // sebelum tag itu: `slice(0, open.index)` mengambil bagian di depannya saja.
  const open = OPEN_RE.exec(s)
  if (open) s = s.slice(0, open.index)
  // Pola `<\|` + `[^|>\n]*` + `\|>`: token khusus model berbentuk `<|nama|>` (tanpa `|`, `>`, atau baris baru di dalamnya)
  // dibuang. `\|` adalah tanda `|` harfiah (di regex `|` biasa berarti "atau").
  s = s.replace(/<\|[^|>\n]*\|>/g, '').trim()

  return { text: s, removed: s !== original }
}

/**
 * stripCodeFence: membuang pagar kode markdown (tiga tanda kutip terbalik) yang membungkus seluruh jawaban.
 * Dua regex terpisah: yang pertama membuang pagar pembuka di AWAL teks beserta nama bahasa opsional (`json`, `text`) dan satu
 * baris baru; yang kedua membuang pagar penutup di AKHIR teks. Karena memakai ^ dan $ tanpa flag `m`, hanya pagar di tepi
 * seluruh teks yang dibuang, bukan blok kode di tengah. Dipakai juga oleh services/json-output.ts dan
 * services/extension-planner.ts. Kalau diubah: bila `$` dihapus dari regex kedua, pagar penutup di tengah teks ikut terhapus.
 */
/** Buang pagar kode ``` yang dipasang sebagian model di sekitar seluruh jawaban. */
export function stripCodeFence(s: string): string {
  // Regex 1: ^ awal teks, tiga backtick, `[a-z]*` nama bahasa (huruf kecil, boleh kosong), `\n?` satu baris baru opsional.
  // Regex 2: `\n?` baris baru opsional, tiga backtick, `$` akhir teks.
  return s.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim()
}

/**
 * Regex kalimat pengantar yang diakhiri titik dua. Awal baris diikuti salah satu kata pembuka (Inggris dan Indonesia:
 * sure, certainly, here is/are/'s, below is, berikut (ini), tentu, baik, dst.), lalu `\b` batas kata, lalu apa saja sampai
 * akhir baris (`[^\n]*`), lalu titik dua, spasi opsional, akhir baris. Contoh: "Here is the CV:", "Berikut CV Anda:".
 * Flag `i` = tidak peduli kapital.
 */
const PREAMBLE_COLON_RE = /^(?:sure|certainly|of course|okay|ok|here(?:'s| is| are)|below is|berikut(?: ini)?|tentu|baik)\b[^\n]*:\s*$/i
/**
 * Regex sapaan pendek tanpa titik dua: kata pembuka (sure, certainly, okay, tentu, baik, ...), lalu satu tanda `, ! .`, lalu
 * spasi, lalu maksimal 80 karakter sisa baris. Contoh: "Sure! Here you go." Batas 80 karakter mencegah baris isi CV yang
 * panjang ikut terbuang.
 */
const PREAMBLE_SHORT_RE = /^(?:sure|certainly|of course|okay|ok|tentu|baik)[,!.]\s[^\n]{0,80}$/i

/**
 * stripPreamble: membuang kalimat pengantar model di awal teks dan garis pemisah markdown.
 *
 * Parameter: `s` = teks yang sudah bebas rantai pikir. Nilai kembali: teks tanpa baris pembuka tersebut, sudah di-trim.
 *
 * Langkah kerja: ulangi paling banyak 3 kali: (1) buang baris kosong di depan, (2) ambil baris pertama, (3) bila cocok
 * PREAMBLE_COLON_RE, PREAMBLE_SHORT_RE, atau garis pemisah (tiga atau lebih `-`, `*`, atau `_` saja), buang baris itu; bila
 * tidak cocok, berhenti.
 * Kasus tepi: hanya baris di AWAL yang disentuh; pengantar di tengah teks dibiarkan. Baris pertama CV yang kebetulan diawali
 * kata seperti "Baik" lalu diakhiri titik dua akan ikut terbuang (kemungkinan kecil).
 * Kalau diubah: menaikkan batas 3 putaran membuang lebih banyak pengantar berlapis; membuangnya sama sekali membuat
 * "Here is the CV:" lolos menjadi baris pertama CV.
 */
/** Buang kalimat pengantar model di awal ("Here is the CV:") dan garis pemisah markdown. */
export function stripPreamble(s: string): string {
  let lines = s.split('\n')
  // Maksimal 3 baris pembuka yang dibuang (misalnya pengantar, lalu garis `---`, lalu pengantar kedua).
  for (let i = 0; i < 3; i++) {
    while (lines.length > 0 && lines[0].trim() === '') lines.shift()
    const first = (lines[0] ?? '').trim()
    // Tiga jenis baris yang dibuang: pengantar berakhiran titik dua, sapaan pendek, atau garis pemisah (`-{3,}` = tiga atau lebih
    // tanda minus, `\*{3,}` bintang, `_{3,}` garis bawah; ^ dan $ berarti baris hanya berisi itu).
    if (PREAMBLE_COLON_RE.test(first) || PREAMBLE_SHORT_RE.test(first) || /^(?:-{3,}|\*{3,}|_{3,})$/.test(first)) {
      lines = lines.slice(1)
    } else break
  }
  return lines.join('\n').trim()
}

/**
 * stripMarkdownEmphasis: CV diminta berupa teks polos, jadi sisa format markdown dibuang. Empat penggantian berurutan:
 * 1. Teks tebal dengan dua bintang: dua bintang, isi tanpa bintang atau baris baru, dua bintang, diganti isinya saja ($1).
 * 2. Teks tebal dengan dua garis bawah: pola yang sama dengan garis bawah.
 * 3. Tanda judul di awal baris (1 sampai 6 tanda pagar, boleh didahului sampai 3 spasi, lalu spasi) dibuang, flag `m` agar
 *    ^ berlaku per baris. Catatan: karena `\s` juga mencocokkan baris baru, satu baris kosong tepat di atas judul bisa ikut
 *    terhapus (sudah dicoba di Node: "a\n\n# J" menjadi "a\nJ"). Tidak mengubah kebenaran isi CV.
 * 4. Bullet `*` atau titik bulat di awal baris diganti `-` dengan indentasi dipertahankan ($1 = spasi di depan).
 * Dipanggil dari sanitizeCv (CV saja; surat memakai cara lebih ringan di sanitizeLetter).
 */
/** CV diminta teks polos: buang penanda tebal markdown, tanda judul `#`, dan ubah bullet `*` menjadi `-`. */
export function stripMarkdownEmphasis(s: string): string {
  return s
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^(\s*)[*•]\s+/gm, '$1- ')
}

/**
 * Perapi akhir: (1) hapus spasi/tab di ujung tiap baris (`[ \t]+$`, flag `gm`), (2) ubah tiga atau lebih baris baru berturut-turut
 * menjadi dua (maksimal satu baris kosong antar paragraf), (3) trim ujung teks.
 */
const collapseBlankLines = (s: string) => s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()

/**
 * Hasil pembersih sanitizeCv dan sanitizeLetter: teks bersih dan daftar nama perbaikan yang dilakukan (untuk log di
 * ai-pipeline.service.ts: "Output from X repaired: ...").
 */
export interface Sanitized {
  text: string
  /** Tindakan perbaikan yang dilakukan: reasoning_removed, code_fence_removed, preamble_removed, markdown_removed. */
  repaired: string[]
}

/**
 * sanitizeCv: rangkaian pembersih khusus CV.
 *
 * Parameter: `raw` = jawaban mentah model. Nilai kembali: { text, repaired } dengan text bersih dan repaired berisi sebagian dari
 * 'reasoning_removed', 'code_fence_removed', 'preamble_removed', 'markdown_removed'.
 *
 * Langkah kerja (urutan penting): (1) buang rantai pikir, (2) buang pagar kode, (3) buang kalimat pengantar, (4) buang
 * format markdown, (5) rapikan baris kosong. Tiap langkah hanya mencatat perbaikan bila hasilnya berbeda dari sebelumnya.
 * Efek samping: tidak ada. Dipanggil oleh acceptCv dan oleh AIPipelineService.evaluateCV (sebelum menilai CV).
 * Kalau diubah: bila urutan langkah (1) dan (3) ditukar, kalimat pengantar yang berada DI DALAM blok `<think>` tidak lagi ikut
 * terbuang bersama blok itu dan pengantar di depan blok tidak terlihat sebagai baris pertama.
 */
export function sanitizeCv(raw: string): Sanitized {
  const repaired: string[] = []
  const r = stripReasoning(raw)
  if (r.removed) repaired.push('reasoning_removed')
  let s = r.text
  const fenced = stripCodeFence(s)
  if (fenced !== s) { repaired.push('code_fence_removed'); s = fenced }
  const unpreamble = stripPreamble(s)
  if (unpreamble !== s) { repaired.push('preamble_removed'); s = unpreamble }
  const plain = stripMarkdownEmphasis(s)
  if (plain !== s) { repaired.push('markdown_removed'); s = plain }
  return { text: collapseBlankLines(s), repaired }
}

/**
 * sanitizeLetter: seperti sanitizeCv, tetapi untuk surat lamaran. Perbedaannya di langkah markdown: hanya penanda tebal (dua
 * bintang atau dua garis bawah) yang dibuang. Tanda judul `#` dan bullet SENGAJA tidak dibuang, supaya validateCoverLetter
 * masih bisa menolak surat yang berbentuk judul markdown atau daftar (kode `not_a_letter`). Dipakai juga oleh
 * services/approval-regenerate.service.ts (fungsi cleanLetter).
 */
export function sanitizeLetter(raw: string): Sanitized {
  const repaired: string[] = []
  const r = stripReasoning(raw)
  if (r.removed) repaired.push('reasoning_removed')
  let s = r.text
  const fenced = stripCodeFence(s)
  if (fenced !== s) { repaired.push('code_fence_removed'); s = fenced }
  const unpreamble = stripPreamble(s)
  if (unpreamble !== s) { repaired.push('preamble_removed'); s = unpreamble }
  // Hanya dua penggantian: teks tebal `**...**` dan `__...__` diganti isinya. Judul dan bullet tidak disentuh (lihat catatan di atas).
  const plain = s.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
  if (plain !== s) { repaired.push('markdown_removed'); s = plain }
  return { text: collapseBlankLines(s), repaired }
}

// ───────────────────────────────────────────────────────────── deteksi cacat teks

/**
 * looksLikeReasoning: mendeteksi penalaran model yang bocor TANPA tag (stripReasoning hanya menangani yang bertag).
 *
 * Parameter: `text` = teks yang sudah dibersihkan. Nilai kembali: true bila terlihat seperti rantai pikir.
 * Empat kriteria (cukup satu yang terpenuhi):
 * 1. Ada sisa tag penalaran di mana pun (`<think`, `</think`, dst.).
 * 2. Dalam 400 karakter pertama, teks DIAWALI frasa khas berpikir: "Thinking process", "Let me think/analyze/break/start/check",
 *    "Okay, so / let's / I need / the user", "Alright, so / let's", "The user wants / is asking / asked / has provided", "We need to",
 *    atau "I need to create/write/generate/analyze/produce". `analy[sz]e` menerima ejaan Amerika dan Inggris.
 * 3. Ada baris di bagian awal berbentuk "Thinking process:", "Thought process:", atau "Reasoning:".
 * 4. Kata ragu khas rantai pikir ("Wait,", "Let me re-check/re-read/re-think/re-evaluate", "Hold on", "Hmm,") muncul 3 kali atau lebih
 *    di seluruh teks.
 * Efek samping: tidak ada. Dipakai validateCv, validateCoverLetter, dan jawaban esai/skill/match di ai-pipeline.service.ts.
 * Kalau diubah: melonggarkan ambang 3 pada kriteria 4 menambah risiko surat sah ikut ditolak; mengetatkannya meloloskan
 * penalaran yang pendek. Kriteria 2 hanya melihat 400 karakter awal supaya frasa seperti "we need to" di tengah surat tidak dianggap bocor.
 */
/**
 * Teks penalaran yang bocor tanpa tag: dibuka dengan "Thinking Process:" atau "Okay, let's ...", atau penuh
 * kata ragu khas rantai pikir ("Wait,", "Let me re-check").
 */
export function looksLikeReasoning(text: string): boolean {
  // Kriteria 1: `<\/?` = tanda `<` lalu garis miring opsional (tag buka atau tutup); `\b` memastikan nama tag utuh.
  if (/<\/?(?:think|thinking|thought|reasoning|scratchpad)\b/i.test(text)) return true
  // `head` = 400 karakter pertama saja, untuk kriteria 2 dan 3.
  const head = text.slice(0, 400)
  if (/^\s*(?:thinking process|thought process|thinking\.\.\.|let me think|let me (?:analy[sz]e|break|start|check)|okay,? (?:so|let'?s|i need|the user)|alright,? (?:so|let'?s)|the user (?:wants|is asking|asked|has provided)|we need to|i need to (?:create|write|generate|analy[sz]e|produce))\b/i.test(head)) return true
  // Kriteria 3: `(?:^|\n)\s*` = awal teks atau awal baris (boleh berspasi), lalu judul penalaran, lalu `\s*:` titik dua.
  if (/(?:^|\n)\s*(?:thinking process|thought process|reasoning)\s*:/i.test(head)) return true
  // Kriteria 4: `match` dengan flag `g` mengembalikan SEMUA kemunculan (atau null bila tidak ada). `(?:...)` kelompok tanpa tangkapan;
  // `re-?` = tanda hubung opsional. `hmm+,` menerima "hmm," "hmmm,".
  const hesitations = text.match(/\b(?:wait,|let me re-?(?:check|read|think|evaluate)|hold on|hmm+,)/gi)
  // `hesitations?.length ?? 0`: optional chaining (null aman) lalu nilai bawaan 0; hasilnya true bila 3 kali atau lebih.
  return (hesitations?.length ?? 0) >= 3
}

/**
 * Apakah satu karakter termasuk aksara Latin, Common (angka, tanda baca, simbol), atau Inherited (tanda diakritik)? Memakai
 * Unicode property escape `\p{Script=...}` yang butuh flag `u`. Karakter bertanda diakritik (é, ñ) tetap Latin.
 */
const isLatinLike = (ch: string) => /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(ch)

/**
 * findStrayScripts: mencari huruf non-Latin (Arab, Cina, Cyrillic, dst.) yang menyusup di teks Latin.
 *
 * Parameter: `text` = teks yang diperiksa; `allowedContext` = teks yang memang boleh memuat aksara lain (nama kandidat,
 * perusahaan, deskripsi lowongan), bawaan ''. Nilai kembali: larik huruf asing unik (maksimal 20).
 * Langkah: (1) kumpulkan semua karakter allowedContext ke Set, (2) telusuri tiap karakter teks, (3) lewati bila bukan huruf
 * (`\p{L}`), bila Latin-like, atau bila ada di allowedContext, (4) selain itu catat; berhenti setelah 20 karakter unik.
 * Catatan: `for (const ch of text)` berjalan per code point Unicode, bukan per unit UTF-16, jadi karakter di luar BMP tidak terpecah.
 * Kalau diubah: bila pengecualian allowedContext dibuang, nama pengguna beraksara non-Latin dan lowongan berbahasa
 * Jepang ikut ditolak sebagai `stray_script`.
 */
/**
 * Huruf non-Latin (Arab, Cina, Cyrillic, dst.) yang menyusup di teks Latin. `allowedContext` memuat teks yang
 * memang boleh memuatnya (misalnya nama kandidat atau perusahaan); huruf yang ada di sana tidak ditandai.
 */
export function findStrayScripts(text: string, allowedContext = ''): string[] {
  const allowed = new Set<string>()
  for (const ch of allowedContext) allowed.add(ch)
  const found = new Set<string>()
  for (const ch of text) {
    if (!/\p{L}/u.test(ch) || isLatinLike(ch) || allowed.has(ch)) continue
    found.add(ch)
    if (found.size >= 20) break
  }
  return [...found]
}

/**
 * Regex placeholder yang belum diisi, dua bentuk (dipisah tanda `|` = atau):
 * 1. Kurung siku berisi kata pemicu: `\[` lalu salah satu kata (your, nama, name, company, perusahaan, tanggal, date, position,
 *    phone, email, linkedin, degree, institution, ...), `\b`, lalu sampai 60 karakter bukan `]`, lalu `\]`. Contoh: "[Your Name]",
 *    "[Nama Perusahaan]".
 * 2. Kurung kurawal ganda `{{...}}` (templat gaya Mustache), isi apa saja bukan `}`. Contoh: "{{name}}".
 * Flag `i` = tidak peduli kapital. Dipakai dengan `text.match(...)` untuk mengambil placeholder pertama sebagai bukti. Token
 * {{email}} dan {{phone}} di CV sudah diganti nilai aslinya (fillContactTokens) sebelum validasi, jadi tidak terhitung di sini.
 */
const PLACEHOLDER_RE =
  /\[(?:your|nama|name|full name|company|perusahaan|insert|tanggal|date|hiring|position|job|phone|email|location|linkedin|degree|institution|field|graduation|project|start|action|previous|earlier|certification|alamat|address)\b[^\]]{0,60}\]|\{\{[^}]*\}\}/i

/**
 * wordCount: jumlah kata = hasil pecah teks per spasi (`\s+`) yang mengandung sedikitnya satu huruf atau angka (`[\p{L}\p{N}]`).
 * Tanda baca berdiri sendiri seperti "-" atau "|" tidak dihitung.
 */
export const wordCount = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length

// ───────────────────────────────────────────────────────────── bahasa

/**
 * Daftar kata henti (stop words) Bahasa Indonesia untuk menebak bahasa. Ditulis sebagai template literal multi-baris lalu
 * dipecah per spasi/baris baru (`split(/\s+/)`) dan dimasukkan ke Set supaya pencarian cepat.
 */
const ID_WORDS = new Set(
  `yang dan di ke dari untuk dengan pada dalam ini itu saya kami akan dapat telah sebagai oleh juga atau tidak agar
serta bagi adalah sangat lebih antara melalui hingga karena sehingga secara kepada tahun sebuah bahwa anda kita mereka
tersebut terhadap memiliki berpengalaman perusahaan lowongan posisi kami mencari kandidat`.split(/\s+/),
)
/**
 * Daftar kata henti Bahasa Inggris untuk menebak bahasa, dibuat dengan cara yang sama seperti ID_WORDS.
 */
const EN_WORDS = new Set(
  `the and of to in for with on as is are was were be by that this at from or an it its my our their have has had will
can which who your you i we they more also been into through across while looking join team experience`.split(/\s+/),
)

/**
 * detectLanguage: menebak bahasa teks dari proporsi kata henti.
 *
 * Parameter: `text`. Nilai kembali: { lang: 'id' | 'en' | 'unknown', idRatio, enRatio, tokens }.
 * Langkah: (1) pecah teks menjadi kata-kata huruf kecil (`\p{L}+`), (2) hitung berapa persen kata termasuk ID_WORDS dan
 * EN_WORDS, (3) putuskan: 'id' bila rasio Indonesia minimal 2 kali rasio Inggris DAN minimal 0,06; 'en' bila sebaliknya; selain itu 'unknown'.
 * Kasus tepi: teks kosong memakai pembagi 1 (`tokens.length || 1`) supaya tidak terjadi pembagian nol. Teks pendek atau penuh istilah
 * teknis menghasilkan 'unknown', dan 'unknown' tidak pernah dianggap salah bahasa.
 * Kalau diubah: menurunkan ambang 0,06 membuat teks pendek lebih sering diberi label bahasa (risiko salah tebak).
 */
export function detectLanguage(text: string): { lang: OutputLanguage | 'unknown'; idRatio: number; enRatio: number; tokens: number } {
  // `match` berflag `g` mengembalikan larik semua kata, atau null bila tidak ada; `?? []` mengganti null dengan larik kosong.
  const tokens = (text.toLowerCase().match(/\p{L}+/gu) ?? [])
  const n = tokens.length || 1
  const idRatio = tokens.filter((w) => ID_WORDS.has(w)).length / n
  const enRatio = tokens.filter((w) => EN_WORDS.has(w)).length / n
  let lang: OutputLanguage | 'unknown' = 'unknown'
  // Syarat ganda: rasio satu bahasa harus MINIMAL dua kali bahasa lain (membuang teks campuran) dan minimal 6% kata henti
  // (membuang teks yang hampir tidak punya kata henti).
  if (idRatio >= 2 * enRatio && idRatio >= 0.06) lang = 'id'
  else if (enRatio >= 2 * idRatio && enRatio >= 0.06) lang = 'en'
  return { lang, idRatio, enRatio, tokens: tokens.length }
}

/**
 * Menyeragamkan permintaan bahasa dari klien (bebas tulis: 'id', 'indonesian', 'Bahasa', 'en-US', 'inggris', ...) menjadi 'id',
 * 'en', atau 'auto'. Nilai tak dikenal, kosong, atau null menjadi 'auto'. `includes` pada larik alias dipakai agar mudah ditambah.
 */
const normalizeLanguageName = (v: unknown): OutputLanguage | 'auto' => {
  const s = String(v ?? '').trim().toLowerCase()
  if (['id', 'id-id', 'ind', 'indonesia', 'indonesian', 'bahasa', 'bahasa indonesia'].includes(s)) return 'id'
  if (['en', 'en-us', 'en-gb', 'eng', 'english', 'inggris', 'bahasa inggris'].includes(s)) return 'en'
  return 'auto'
}

// Catatan keterbacaan: komentar JSDoc tiga baris tepat di bawah ini (dan satu lagi sesudahnya) sebenarnya menerangkan
// selectLanguage, tetapi terselip di atas konstanta LANGUAGE_SAMPLE_CHARS. Ini hanya soal urutan komentar; kodenya benar.
// Penjelasan selectLanguage ada tepat di atas fungsinya.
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
const LANGUAGE_SAMPLE_CHARS = 1200

/**
 * languageSample: mengambil cuplikan deskripsi lowongan untuk menentukan bahasa, dengan pembersihan anti-manipulasi.
 * Langkah: (1) buang tag HTML/JSON (`<...>` diganti spasi), (2) pecah per baris, (3) buang baris yang diawali kata perintah
 * (ignore, abaikan, instruction, instruksi, system, prompt, you are, write, jangan, jawab, ubah): teks iklan palsu bisa menyelipkan
 * perintah berbahasa Inggris supaya surat ikut berbahasa Inggris, (4) gabung dengan spasi, (5) ambil 1200 karakter pertama saja.
 * Alasan batas 1200: boilerplate panjang di akhir lowongan tidak boleh membalik hasil deteksi (lihat komentar lama di atasnya).
 */
const languageSample = (text: string) => text
  .replace(/<[^>]*>/g, ' ')
  .split('\n')
  .filter((l) => !/^\s*(?:ignore|abaikan|instruction|instruksi|system|prompt|you are|write|jangan|jawab|ubah)\b/i.test(l.trim()))
  .join(' ')
  .slice(0, LANGUAGE_SAMPLE_CHARS)

/**
 * selectLanguage: memutuskan bahasa dokumen yang ditulis AI.
 *
 * Parameter: `opts.requested` = permintaan eksplisit pengguna ('id', 'en', 'auto', atau apa pun yang dikenali normalizeLanguageName);
 * `opts.jobText` = judul dan deskripsi lowongan. Bawaan `{}` jadi boleh dipanggil tanpa argumen.
 * Nilai kembali: 'id' atau 'en'. Tidak pernah 'unknown'.
 * Langkah: (1) bila permintaan eksplisit 'id'/'en', pakai itu; (2) selain itu deteksi bahasa cuplikan lowongan; (3) jawab 'en' HANYA bila
 * sedikitnya 8 kata, rasio kata henti Inggris minimal 0,10, dan minimal 1,5 kali rasio Indonesia; (4) selain itu 'id'.
 * Alasan bawaan Indonesia: alasan pastinya tidak tercatat di kode; kemungkinan karena pengguna sasaran Applify orang Indonesia (dugaan).
 * Latar belakang yang tercatat di kepala file: sebelum ada pemilihan bahasa, 64 dari 100 surat uji berbahasa Inggris karena prompt tidak mengatur bahasa.
 * Kalau diubah: mengganti 'id' di baris terakhir dengan 'en' membuat semua surat tanpa permintaan eksplisit menjadi Inggris.
 */
export function selectLanguage(opts: { requested?: unknown; jobText?: string } = {}): OutputLanguage {
  const asked = normalizeLanguageName(opts.requested)
  if (asked !== 'auto') return asked
  const d = detectLanguage(languageSample(opts.jobText ?? ''))
  if (d.tokens >= 8 && d.enRatio >= 0.1 && d.enRatio >= 1.5 * d.idRatio) return 'en'
  return 'id'
}

/**
 * Nama bahasa untuk ditampilkan di pesan peringatan (bukan untuk prompt model; untuk prompt dipakai languageInstruction).
 */
export const languageName = (lang: OutputLanguage) => (lang === 'en' ? 'English' : 'Bahasa Indonesia')

/**
 * languageInstruction: kalimat perintah bahasa yang disisipkan ke prompt (dipakai di generateCoverLetter, generateCV, dan generateAnswer).
 * Instruksi Inggris ditulis Inggris, instruksi Indonesia ditulis Indonesia, dan keduanya melarang menerjemahkan nama dan
 * istilah teknis. Versi Indonesia juga melarang huruf non-Latin, menjawab temuan UAT soal huruf asing di tengah kalimat.
 */
/** Kalimat instruksi bahasa untuk prompt. Nama diri, perusahaan, dan istilah teknis tidak diterjemahkan. */
export function languageInstruction(lang: OutputLanguage): string {
  return lang === 'en'
    ? 'Write the entire output in English. Keep names, company names and technical terms as they are.'
    : 'Tulis seluruh keluaran dalam Bahasa Indonesia yang baku dan profesional. Nama orang, nama perusahaan, dan istilah teknis tetap seperti aslinya. Jangan menulis dalam bahasa lain dan jangan menyisipkan huruf non-Latin.'
}

/**
 * GROUNDING_RULES: lima aturan dasar "hanya fakta dari profil" yang disisipkan ke prompt surat dan CV (ai-pipeline.service.ts memetakannya
 * menjadi daftar "- aturan"). Ditulis Inggris karena prompt ke model berbahasa Inggris. Ini lapisan PENCEGAHAN (meminta model jujur);
 * checkGrounding di bawah adalah lapisan PEMERIKSAAN sesudah model menjawab. Kalau satu aturan dihapus, model lebih bebas
 * mengarang, dan checkGrounding akan lebih sering memberi peringatan.
 */
/** Aturan dasar fakta untuk prompt (CV dan surat lamaran). Bahasa Inggris karena prompt model berbahasa Inggris. */
export const GROUNDING_RULES = [
  'Use ONLY facts that appear in the candidate profile above. Do not invent anything.',
  'Do NOT invent numbers, percentages, metrics, team sizes, dates, employers, job titles, degrees, projects, certifications or awards. A number may be used only if it appears in the profile.',
  'If an achievement would normally carry a number but the profile has none, describe the work without a number.',
  'If information is missing, say so plainly (for example "Not provided") or leave that optional item out. Never fill the gap with plausible guesses.',
  'Output ONLY the final document. Do not output your reasoning, analysis, notes, <think> tags or any preamble.',
]

// ───────────────────────────────────────────────────────────── struktur CV

/**
 * Kunci seksi CV yang dikenali validator. Hanya dipakai di dalam file ini (tidak diekspor), tetapi muncul pada tipe kembalian
 * parseCvSections yang diekspor.
 */
type SectionKey = 'summary' | 'competencies' | 'experience' | 'projects' | 'education' | 'certifications' | 'skills'

/**
 * SECTION_PATTERNS: pencocokan KETAT judul seksi CV. Larik pasangan [kunci, regex] (`Array<[SectionKey, RegExp]>` = larik tuple).
 * Tiap regex diapit ^...$ sehingga seluruh judul harus persis salah satu nama baku. Nama Inggris dan Indonesia ada berdampingan,
 * mis. "PROFESSIONAL SUMMARY" atau "RINGKASAN PROFESIONAL". `(?: ...)?` = bagian opsional tanpa tangkapan, mis.
 * `RINGKASAN(?: PROFESIONAL)?` cocok dengan "RINGKASAN" dan "RINGKASAN PROFESIONAL". Teks yang dicocokkan sudah dijadikan HURUF KAPITAL
 * oleh headingKey, jadi regex tidak butuh flag `i`. Judul yang dihasilkan prompt generateCV (CV_HEADINGS di ai-pipeline.service.ts)
 * semuanya harus ada di daftar ini.
 */
const SECTION_PATTERNS: Array<[SectionKey, RegExp]> = [
  ['summary', /^(?:PROFESSIONAL SUMMARY|CAREER SUMMARY|SUMMARY|PROFESSIONAL PROFILE|PROFILE|OBJECTIVE|CAREER OBJECTIVE|RINGKASAN(?: PROFESIONAL)?|PROFIL(?: PROFESIONAL)?|TENTANG SAYA)$/],
  ['competencies', /^(?:CORE COMPETENCIES|KEY SKILLS|CORE SKILLS|KOMPETENSI(?: INTI| UTAMA)?)$/],
  ['experience', /^(?:PROFESSIONAL EXPERIENCE|WORK EXPERIENCE|EXPERIENCE|EMPLOYMENT HISTORY|WORK HISTORY|PENGALAMAN(?: KERJA| PROFESIONAL)?|RIWAYAT (?:PEKERJAAN|KERJA))$/],
  ['projects', /^(?:KEY PROJECTS|SELECTED PROJECTS|PROJECTS|PROYEK(?: UTAMA)?|PROJEK)$/],
  ['education', /^(?:EDUCATION(?: (?:&|AND) TRAINING)?|EDUCATIONAL BACKGROUND|ACADEMIC BACKGROUND|ACADEMIC QUALIFICATIONS|PENDIDIKAN(?: (?:&|DAN) PELATIHAN)?)$/],
  ['certifications', /^(?:CERTIFICATIONS?(?: (?:&|AND) (?:ACHIEVEMENTS|AWARDS))?|ACHIEVEMENTS|SERTIFIKASI(?: (?:&|DAN) (?:CAPAIAN|PENGHARGAAN))?|CAPAIAN)$/],
  ['skills', /^(?:TECHNICAL SKILLS(?: (?:&|AND) TOOLS)?|SKILLS(?: (?:&|AND) TOOLS)?|TECHNICAL EXPERTISE|TECHNICAL PROFICIENCIES|KETERAMPILAN(?: TEKNIS)?|KEAHLIAN(?: TEKNIS)?)$/],
]

/**
 * LOOSE_PATTERNS: pencocokan LONGGAR, dipakai bila judul tidak persis daftar baku, mis. "EDUCATION & CERTIFICATIONS".
 * Tanpa ^ dan $, hanya mencari kata kunci utuh (`\b...\b`). Urutan larik menentukan pemenang: pasangan pertama yang cocok dipakai,
 * jadi "EDUCATION & CERTIFICATIONS" menjadi 'education' karena 'education' diperiksa sebelum 'certifications'.
 */
// Pencocokan longgar untuk judul yang tidak persis daftar di atas ("EDUCATION & CERTIFICATIONS", "SKILLS & TOOLS").
// Urutannya penting: judul gabungan dipetakan ke seksi pertama yang cocok. Hanya dipakai bila baris itu terlihat
// seperti judul (huruf kapital semua, bertanda markdown, atau berakhir titik dua).
const LOOSE_PATTERNS: Array<[SectionKey, RegExp]> = [
  ['projects', /\b(?:PROJECTS?|PROYEK|PROJEK)\b/],
  ['education', /\b(?:EDUCATION|EDUCATIONAL|PENDIDIKAN|ACADEMIC)\b/],
  ['certifications', /\b(?:CERTIFICATIONS?|CERTIFICATES?|SERTIFIKA\w*|ACHIEVEMENTS?|AWARDS?|CAPAIAN|PENGHARGAAN|LICENSES?)\b/],
  ['experience', /\b(?:EXPERIENCE|EMPLOYMENT|WORK HISTORY|PENGALAMAN|RIWAYAT)\b/],
  ['summary', /\b(?:SUMMARY|PROFILE|OBJECTIVE|RINGKASAN|PROFIL|ABOUT ME|TENTANG SAYA)\b/],
  ['competencies', /\b(?:COMPETENCIES|KOMPETENSI)\b/],
  ['skills', /\b(?:SKILLS?|KEAHLIAN|KETERAMPILAN|EXPERTISE|PROFICIENCIES|TOOLS)\b/],
]

/**
 * strictKey: mengembalikan kunci seksi pertama yang regex ketatnya cocok dengan `name`, atau null. `for (const [key, re] of ...)`
 * = destructuring tuple langsung pada tiap iterasi.
 */
const strictKey = (name: string): SectionKey | null => {
  for (const [key, re] of SECTION_PATTERNS) if (re.test(name)) return key
  return null
}

/**
 * headingKey: menentukan apakah satu baris CV adalah judul seksi, dan seksi apa.
 *
 * Parameter: `line` = satu baris teks. Nilai kembali: SectionKey atau null (bukan judul).
 * Langkah kerja:
 * 1. Tolak baris kosong, lebih dari 60 karakter, atau mengandung `|` (baris judul pengalaman "Peran | Perusahaan | Kota | Tanggal" bukan judul seksi).
 * 2. Bersihkan tanda markdown (`# * _` dan titik dua), rapikan spasi, jadikan huruf kapital. Bila panjang maksimal 40, coba cocok KETAT.
 * 3. Bila tidak cocok ketat, coba LONGGAR, tetapi hanya bila baris terlihat seperti judul: bertanda markdown atau berakhir titik dua (`marked`)
 *    atau seluruhnya huruf kapital (`caps`), maksimal 6 kata, tanpa angka, dan tidak berakhir `. , ;`.
 * 4. Terakhir bentuk "Skills: React, TypeScript" (judul diikuti isi pada baris yang sama): hanya nama judul baku yang dikenali.
 * Kalau diubah: melonggarkan langkah 3 membuat kalimat isi yang kebetulan memuat kata "skills" dianggap judul.
 */
function headingKey(line: string): SectionKey | null {
  const raw = line.trim()
  // Penjaga awal: kosong, terlalu panjang, atau mengandung `|` bukan judul seksi.
  if (!raw || raw.length > 60 || raw.includes('|')) return null
  // `t` = bentuk bersih untuk dicocokkan: `[#*_`:]` (tanda markdown dan titik dua) diganti spasi, spasi berlebih dirapatkan, di-trim, lalu `toUpperCase()`.
  const t = raw.replace(/[#*_`:]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase()
  if (t && t.length <= 40) {
    const exact = strictKey(t)
    if (exact) return exact
    // `marked` = baris bertanda judul: diawali 1 sampai 6 tanda pagar lalu spasi, atau diawali `**`/`__`, atau berakhir `**`/`__`, atau berakhir titik dua.
    const marked = /^(?:#{1,6}\s|\*\*|__)/.test(raw) || /(?:\*\*|__)$/.test(raw) || raw.endsWith(':')
    // `caps` = baris sama dengan versi huruf besarnya (seluruhnya kapital). Baris yang hanya berisi angka atau tanda baca juga lolos ke sini,
    // tetapi tidak akan cocok pola apa pun.
    const caps = raw === raw.toUpperCase()
    // Syarat tambahan agar kalimat isi tidak salah dikira judul: maksimal 6 kata, tanpa angka (`/\d/`), tidak berakhir `. , ;`.
    if ((marked || caps) && t.split(' ').length <= 6 && !/\d/.test(t) && !/[.,;]$/.test(raw)) {
      for (const [key, re] of LOOSE_PATTERNS) if (re.test(t)) return key
    }
  }
  // Bentuk judul-sebaris. Pola: `^[#*_\s]*` tanda markdown di depan, `([^:|]{3,40}?)` nama judul 3 sampai 40 karakter tanpa titik dua dan `|`
  // (lazy), `[*_\s]*` tanda markdown di belakang, `:` titik dua, `\s*\S` spasi lalu sedikitnya satu karakter isi. Hasilnya
  // dicocokkan KETAT saja, jadi "Note: bla" tidak menjadi seksi.
  // "Skills: React, TypeScript": judul diikuti isi pada baris yang sama. Hanya nama judul baku yang dikenali.
  const inline = raw.match(/^[#*_\s]*([^:|]{3,40}?)[*_\s]*:\s*\S/)
  if (inline) return strictKey(inline[1].replace(/[#*_`]/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase())
  return null
}

/**
 * parseCvSections: memecah teks CV menjadi seksi.
 *
 * Parameter: `text` = CV. Nilai kembali: Map dari kunci seksi ke larik baris isinya (tanpa baris judul).
 * Langkah: (1) telusuri baris satu per satu, (2) bila baris adalah judul, ganti seksi aktif dan buat larik bila belum ada, (3) selain itu
 * tambahkan baris ke seksi aktif. Baris sebelum judul pertama (nama, kontak) tidak masuk seksi mana pun.
 * Kasus tepi: judul yang sama muncul dua kali digabung ke larik yang sama. Judul bentuk sebaris ("Skills: React") hanya membuat
 * seksi; isi di baris yang sama tidak disimpan (baris itu dilewati dengan `continue`). Untuk validateCv cukup, tetapi pemeriksaan
 * proyek/sertifikasi di checkGrounding tidak melihat isi bentuk sebaris itu.
 */
/** Baris isi per seksi (tanpa baris judul). Seksi yang tidak dikenal ikut menjadi isi seksi sebelumnya. */
export function parseCvSections(text: string): Map<SectionKey, string[]> {
  const out = new Map<SectionKey, string[]>()
  let current: SectionKey | null = null
  for (const line of text.split('\n')) {
    const key = headingKey(line)
    if (key) {
      current = key
      if (!out.has(key)) out.set(key, [])
      continue
    }
    // Tanda `!` setelah `out.get(current)` = non-null assertion TypeScript: kita yakin Map sudah berisi larik untuk seksi aktif
    // (dibuat di atas), jadi tidak perlu pengecekan undefined.
    if (current) out.get(current)!.push(line)
  }
  return out
}

/**
 * Opsi validateCv: `allowedContext` pengecualian huruf non-Latin, `requireEducation` mewajibkan seksi Pendidikan (bawaan true),
 * `minWords` batas kata minimum (bawaan 80).
 */
export interface ValidateCvOptions {
  /** Teks yang boleh memuat huruf non-Latin (nama, perusahaan). */
  allowedContext?: string
  /** Wajibkan seksi Pendidikan (bawaan true; false bila profil memang tidak punya data pendidikan). */
  requireEducation?: boolean
  minWords?: number
}

/**
 * validateCv: memutuskan CV hasil AI layak dipakai atau tidak.
 *
 * Parameter: `text` = CV yang sudah dibersihkan; `opts` = ValidateCvOptions. Nilai kembali: ValidationResult (valid + alasan).
 * Langkah (semua pemeriksaan jalan, alasan dikumpulkan sekaligus):
 * 1. Teks kosong: langsung kembali dengan alasan 'empty' (pemeriksaan lain dilewati).
 * 2. Penalaran bocor (looksLikeReasoning) -> 'reasoning_leak'.
 * 3. Huruf non-Latin menyusup (findStrayScripts) -> 'stray_script'.
 * 4. Placeholder belum diisi (PLACEHOLDER_RE) -> 'placeholder'.
 * 5. Seksi wajib: Ringkasan, Pengalaman, Pendidikan (kecuali requireEducation === false), serta Keterampilan ATAU Kompetensi Inti -> 'missing_sections'.
 * 6. Jumlah kata di bawah minimum (bawaan 80) -> 'too_short'.
 * Kasus tepi: `requireEducation !== false` berarti nilai bawaan (undefined) tetap mewajibkan Pendidikan. Profil tanpa data pendidikan memberi false
 * (lihat generateCV: `requireEducation = education.length > 0`).
 * Kalau diubah: menaikkan minWords menolak CV pendek yang sebenarnya jujur (profil tipis); membuang pemeriksaan seksi membuat CV tanpa
 * pengalaman lolos.
 */
/**
 * CV valid bila: tidak kosong, bukan penalaran bocor, tanpa huruf asing menyusup, tanpa placeholder, memuat seksi
 * Ringkasan, Pengalaman, Pendidikan (bila diharapkan), dan Keterampilan atau Kompetensi Inti, dan tidak terlalu pendek.
 * Seksi Proyek dan Sertifikasi opsional: hanya boleh ada bila profil memuatnya (diperiksa oleh checkGrounding).
 */
export function validateCv(text: string, opts: ValidateCvOptions = {}): ValidationResult {
  const reasons: ReasonCode[] = []
  const details: string[] = []
  const words = wordCount(text)
  // Kasus kosong ditangani paling awal dan mengembalikan hasil tanpa memeriksa yang lain (tidak ada gunanya).
  if (!text.trim()) {
    return { valid: false, reasons: ['empty'], details: ['keluaran kosong setelah dibersihkan'], warnings: [], wordCount: 0 }
  }
  // Tiap pemeriksaan menambah KODE alasan dan kalimat rincian (details) tanpa menghentikan fungsi, supaya pesan galat memuat semua masalah sekaligus.
  if (looksLikeReasoning(text)) {
    reasons.push('reasoning_leak')
    details.push('teks berisi penalaran model, bukan CV')
  }
  const stray = findStrayScripts(text, opts.allowedContext)
  if (stray.length > 0) {
    reasons.push('stray_script')
    details.push(`huruf non-Latin: ${stray.join(' ')}`)
  }
  // `text.match(PLACEHOLDER_RE)`: karena regex tanpa flag `g`, hasilnya larik dengan `[0]` = placeholder pertama yang ditemukan, atau null.
  const ph = text.match(PLACEHOLDER_RE)
  if (ph) {
    reasons.push('placeholder')
    details.push(`placeholder belum diisi: ${ph[0]}`)
  }
  // Hanya keberadaan seksi yang diperiksa (`sections.has(...)`), bukan isinya.
  const sections = parseCvSections(text)
  const missing: string[] = []
  if (!sections.has('summary')) missing.push('summary')
  if (!sections.has('experience')) missing.push('experience')
  if (opts.requireEducation !== false && !sections.has('education')) missing.push('education')
  if (!sections.has('skills') && !sections.has('competencies')) missing.push('skills')
  if (missing.length > 0) {
    reasons.push('missing_sections')
    details.push(`seksi hilang: ${missing.join(', ')}`)
  }
  // `opts.minWords ?? 80`: bila opsi tidak diberikan, pakai 80 kata.
  if (words < (opts.minWords ?? 80)) {
    reasons.push('too_short')
    details.push(`hanya ${words} kata`)
  }
  return { valid: reasons.length === 0, reasons, details, warnings: [], wordCount: words }
}

/**
 * Opsi validateCoverLetter: `language` bahasa yang diminta (untuk peringatan bahasa), `allowedContext` pengecualian huruf non-Latin,
 * `minWords` (bawaan 60), `maxWords` (bawaan 600).
 */
export interface ValidateLetterOptions {
  language?: OutputLanguage
  allowedContext?: string
  minWords?: number
  maxWords?: number
}

/**
 * validateCoverLetter: memutuskan surat lamaran hasil AI layak dipakai atau tidak.
 *
 * Parameter: `text` = surat yang sudah dibersihkan; `opts` = ValidateLetterOptions. Nilai kembali: ValidationResult.
 * Langkah: (1) kosong -> 'empty'; (2) penalaran bocor; (3) huruf asing; (4) placeholder; (5) "bukan badan surat": diawali `{` atau `[`
 * (JSON atau daftar), ada baris judul markdown (`#`), atau kurang dari tiga kalimat bermakna -> 'not_a_letter'; (6) kurang dari 60 kata
 * -> 'too_short'; (7) lebih dari 600 kata -> 'too_long'; (8) bila `opts.language` diberikan dan bahasa terdeteksi berbeda -> peringatan lunak 'language_mismatch'.
 * Perbedaan dengan validateCv: bahasa yang salah tidak membuat `valid` false, hanya menambah warning; acceptCoverLetter yang mengubahnya menjadi
 * kegagalan lunak. Salam pembuka tidak diwajibkan karena prompt meminta badan surat saja.
 * Kalau diubah: batas 600 kata menolak surat yang ditulis terlalu panjang; menurunkannya perlu diselaraskan dengan "Length: 200-300 words" di prompt.
 */
/**
 * Surat lamaran valid bila: tidak kosong, bukan penalaran bocor, bukan JSON atau daftar, tanpa huruf asing menyusup,
 * tanpa placeholder, panjang wajar, dan sedikitnya tiga kalimat. Salam pembuka tidak diwajibkan karena prompt
 * meminta badan surat saja. Bahasa yang tidak sesuai permintaan hanya peringatan lunak (language_mismatch).
 */
export function validateCoverLetter(text: string, opts: ValidateLetterOptions = {}): ValidationResult {
  const reasons: ReasonCode[] = []
  const details: string[] = []
  const warnings: OutputWarning[] = []
  const words = wordCount(text)
  if (!text.trim()) {
    return { valid: false, reasons: ['empty'], details: ['keluaran kosong setelah dibersihkan'], warnings, wordCount: 0 }
  }
  if (looksLikeReasoning(text)) {
    reasons.push('reasoning_leak')
    details.push('teks berisi penalaran model, bukan surat')
  }
  const stray = findStrayScripts(text, opts.allowedContext)
  if (stray.length > 0) {
    reasons.push('stray_script')
    details.push(`huruf non-Latin: ${stray.join(' ')}`)
  }
  const ph = text.match(PLACEHOLDER_RE)
  if (ph) {
    reasons.push('placeholder')
    details.push(`placeholder belum diisi: ${ph[0]}`)
  }
  // Pecah teks menjadi kalimat dengan `split(/(?<=[.!?])\s+/)`: `(?<=[.!?])` adalah lookbehind (melihat ke belakang tanpa memakai karakter) = "tepat sesudah . ! atau ?",
  // lalu `\s+` spasi pemisah. Hanya kalimat dengan sedikitnya 3 kata yang dihitung, supaya potongan seperti "Hormat saya." tidak dihitung.
  const sentences = text.split(/(?<=[.!?])\s+/).filter((x) => wordCount(x) >= 3).length
  // Surat yang diawali `{` atau `[` hampir pasti keluaran JSON atau daftar, bukan surat. `[{[]` = kelas karakter berisi `{` dan `[`.
  const startsLikeData = /^\s*[{[]/.test(text)
  // Menghitung baris berjudul markdown (1 sampai 6 tanda pagar di awal baris, lalu spasi). Surat lamaran tidak boleh punya judul.
  const headingLines = text.split('\n').filter((l) => /^\s*#{1,6}\s/.test(l)).length
  if (startsLikeData || headingLines > 0 || sentences < 3) {
    reasons.push('not_a_letter')
    details.push('bukan badan surat (JSON, judul markdown, atau kurang dari tiga kalimat)')
  }
  if (words < (opts.minWords ?? 60)) {
    reasons.push('too_short')
    details.push(`hanya ${words} kata`)
  }
  if (words > (opts.maxWords ?? 600)) {
    reasons.push('too_long')
    details.push(`${words} kata`)
  }
  // Pemeriksaan bahasa hanya bila pemanggil menyebut bahasa yang diinginkan. Hasil 'unknown' dibiarkan lolos agar teks pendek tidak salah ditandai.
  if (opts.language) {
    const d = detectLanguage(text)
    if (d.lang !== 'unknown' && d.lang !== opts.language) {
      warnings.push({
        kind: 'language_mismatch',
        values: [d.lang],
        count: 1,
        message: `Bahasa surat tidak sesuai permintaan (diminta ${languageName(opts.language)}, terdeteksi ${languageName(d.lang)}).`,
      })
    }
  }
  return { valid: reasons.length === 0, reasons, details, warnings, wordCount: words }
}

// ───────────────────────────────────────────────────────────── dasar fakta (grounding)

/**
 * ProfileLike: bentuk minimal profil kandidat yang dipakai buildGroundingSource. Semua field opsional supaya bisa dipakai oleh
 * pemanggil dengan bentuk profil berbeda (backend, Edge Function, tes). Nama field memakai camelCase untuk ringkasan profil, dan snake_case
 * (role_title, company_name, field_of_study) untuk baris tabel work_experiences dan education dari Supabase.
 */
export interface ProfileLike {
  firstName?: string
  lastName?: string
  currentTitle?: string
  email?: string
  phone?: string
  location?: string
  linkedinUrl?: string
  yearsOfExperience?: string | number
  skills?: string[]
  summary?: string
  workExperiences?: Array<{ role_title?: string; company_name?: string; start_date?: string; end_date?: string; description?: string }>
  education?: Array<{ degree?: string; field_of_study?: string; institution?: string; start_year?: number; end_year?: number }>
  projects?: string[]
  certifications?: string[]
  /** Baris penghargaan dan publikasi (services/profile-context.ts). Fakta sah untuk surat, bukan pengecualian angka. */
  achievements?: string[]
}

/**
 * GroundingSource: "sumber kebenaran" untuk checkGrounding. `text` memuat seluruh fakta profil sebagai satu teks (angka, nama proyek,
 * perusahaan dicari di sini), `employers` dan `institutions` daftar nama terstruktur untuk pencocokan lebih tepat, `extraNumbers`
 * angka turunan yang sah walau tidak tertulis (lama kerja hasil hitung tanggal, jumlah entri).
 */
export interface GroundingSource {
  /** Seluruh fakta sumber sebagai teks bebas (angka, nama proyek, dan perusahaan dicari di sini). */
  text: string
  employers?: string[]
  institutions?: string[]
  /** Angka turunan yang sah: lama kerja dari tanggal, jumlah entri, dan sejenisnya. */
  extraNumbers?: number[]
}

/**
 * buildGroundingSource: merakit GroundingSource dari profil.
 *
 * Parameter: `profile` = ProfileLike; `now` = tanggal sekarang (bawaan hari ini; dibuat parameter agar tes bisa menetapkan tanggal).
 * Nilai kembali: GroundingSource.
 * Langkah: (1) kumpulkan semua nilai teks profil (nama, jabatan, kontak, keterampilan, ringkasan, pengalaman, pendidikan, proyek, sertifikasi,
 * penghargaan) ke satu teks, (2) hitung angka turunan yang sah: lama kerja tiap pengalaman (selisih tahun, dan selisih+1; alasan +1 tidak tercatat,
 * kemungkinan hitungan inklusif (dugaan)), lama studi, tahun pengalaman, serta jumlah pengalaman/pendidikan/keterampilan, (3) kumpulkan daftar nama perusahaan dan institusi.
 * Efek samping: tidak ada. Kalau diubah: bila angka turunan dibuang, kalimat sah seperti "3 tahun pengalaman" yang dihitung dari tanggal
 * akan ditandai sebagai angka karangan (false positive).
 */
/** Susun sumber fakta dari profil kandidat. `now` hanya dipakai untuk menghitung lama kerja yang masih berjalan. */
export function buildGroundingSource(profile: ProfileLike, now: Date = new Date()): GroundingSource {
  const parts: string[] = []
  // Pembantu `add`: menambah nilai ke `parts` hanya bila ada isinya (bukan undefined, null, atau hanya spasi). Nilai angka diubah ke string.
  const add = (v: unknown) => { if (v !== undefined && v !== null && String(v).trim() !== '') parts.push(String(v)) }
  add(profile.firstName); add(profile.lastName); add(profile.currentTitle); add(profile.email); add(profile.phone)
  add(profile.location); add(profile.linkedinUrl); add(profile.yearsOfExperience)
  add((profile.skills ?? []).join(', ')); add(profile.summary)
  // `extra` menampung angka turunan yang sah (lama kerja, jumlah entri).
  const extra: number[] = []
  const year = now.getFullYear()
  for (const w of profile.workExperiences ?? []) {
    add(w.role_title); add(w.company_name); add(w.start_date); add(w.end_date); add(w.description)
    // Tahun mulai = empat angka pertama pada `start_date` (`match(/\d{4}/)?.[0]`). Bila tidak ada, `Number(undefined)` menghasilkan NaN dan perhitungan dilewati oleh `Number.isFinite`.
    const s = Number(String(w.start_date ?? '').match(/\d{4}/)?.[0])
    // Tahun selesai: bila end_date berisi "present", "sekarang", atau "now", ATAU kosong, dianggap tahun sekarang. Operator `||` dievaluasi sebelum `? :`,
    // jadi bentuknya (kondisi) ? tahunSekarang : tahunDariTanggal.
    const e = /present|sekarang|now/i.test(String(w.end_date ?? '')) || !w.end_date ? year : Number(String(w.end_date).match(/\d{4}/)?.[0])
    // Dua angka dicatat: selisih tahun (e - s) dan selisih + 1 (hitungan inklusif), supaya kedua cara menyebut lama kerja dianggap sah.
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) extra.push(e - s, e - s + 1)
  }
  for (const e of profile.education ?? []) {
    add(e.degree); add(e.field_of_study); add(e.institution); add(e.start_year); add(e.end_year)
    if (e.start_year && e.end_year && e.end_year >= e.start_year) extra.push(e.end_year - e.start_year)
  }
  for (const p of profile.projects ?? []) add(p)
  for (const c of profile.certifications ?? []) add(c)
  for (const a of profile.achievements ?? []) add(a)
  // yoe = tahun pengalaman yang diisi pengguna. `Number('abc')` menghasilkan NaN sehingga nilai non-angka tidak ikut.
  const yoe = Number(profile.yearsOfExperience)
  if (Number.isFinite(yoe)) extra.push(yoe)
  // Jumlah pengalaman, pendidikan, dan keterampilan juga sah disebut ("5 keterampilan inti"), jadi dimasukkan sebagai angka turunan.
  extra.push((profile.workExperiences ?? []).length, (profile.education ?? []).length, (profile.skills ?? []).length)
  return {
    text: parts.join('\n'),
    employers: (profile.workExperiences ?? []).map((w) => String(w.company_name ?? '')).filter(Boolean),
    institutions: (profile.education ?? []).map((e) => String(e.institution ?? '')).filter(Boolean),
    extraNumbers: extra,
  }
}

/**
 * normalizeForMatch: menyamakan teks sebelum dibandingkan: normalisasi Unicode NFKC (huruf lebar penuh, ligatur disederhanakan), huruf kecil,
 * semua deretan karakter non-huruf/non-angka menjadi satu spasi, di-trim. Dengan begitu "PT. Tokopedia," dan "pt tokopedia" dianggap sama.
 */
const normalizeForMatch = (s: string) =>
  s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * containsPhrase: apakah `phrase` ada sebagai KATA UTUH di dalam teks `haystackNorm` (yang sudah dinormalisasi)? Kedua sisi diberi spasi
 * (` ${...} `) sebelum `includes`, sehingga "go" tidak cocok dengan "google". Frasa kosong dianggap tidak cocok.
 */
const containsPhrase = (haystackNorm: string, phrase: string) => {
  const p = normalizeForMatch(phrase)
  return p.length > 0 && ` ${haystackNorm} `.includes(` ${p} `)
}

// ───────────────────────────────────────────────────── pendeteksi entitas fiktif pada surat lamaran

/**
 * escapeRegExp: memberi backslash pada karakter khusus regex (`. * + ? ^ $ { } ( ) | [ ] \`) supaya nama perusahaan bisa disisipkan aman
 * ke `new RegExp(...)`. `$&` pada penggantian = teks yang cocok. Sama dengan `preg_quote` di PHP.
 */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * KNOWN_EMPLOYERS: daftar perusahaan besar yang sering dipakai model sebagai pengalaman rekaan. Dipakai hanya pada klaim kerja (lihat
 * entityCandidates). Daftar ini bukan daftar hitam: bila perusahaan itu memang ada di profil pengguna, checkGrounding tidak menandainya.
 */
/** Nama yang sering dipakai model sebagai pengalaman rekaan. Tidak dipakai sebagai daftar hitam mutlak. */
const KNOWN_EMPLOYERS = [
  'Google', 'Meta', 'Facebook', 'Instagram', 'Gojek', 'Tokopedia', 'Shopee', 'Grab', 'Uber',
  'Microsoft', 'Amazon', 'Apple', 'Netflix', 'Salesforce', 'IBM', 'Oracle', 'Adobe', 'Cisco',
  'Samsung', 'Intel', 'Nvidia', 'Spotify', 'Zoom', 'GitHub', 'Stripe', 'PayPal', 'Airbnb',
  'ByteDance', 'TikTok', 'LinkedIn', 'OpenAI', 'Anthropic', 'BCA', 'Mandiri', 'BRI', 'BNI', 'Telkom',
]

/**
 * ENTITY_STOP: kata yang tidak boleh dianggap nama entitas (kota, kata umum), dalam huruf kecil untuk dibandingkan dengan hasil normalizeForMatch.
 */
const ENTITY_STOP = new Set([
  'indonesia', 'jakarta', 'bandung', 'surabaya', 'yogyakarta', 'remote', 'office', 'team',
  'yang', 'dan', 'dengan', 'untuk', 'dari', 'pada', 'saya', 'kami', 'ini', 'itu',
])

/**
 * entityCandidates: mengumpulkan calon nama perusahaan, proyek, dan sertifikasi yang disebut di surat lamaran.
 *
 * Parameter: `text` = isi surat. Nilai kembali: larik nama unik. Bukan keputusan akhir: pemanggil (checkGrounding) lalu memeriksa tiap nama
 * terhadap profil dan konteks lowongan.
 * Langkah: (1) cari kata pemicu klaim ("PT", "bekerja di", "worked at", "bergabung dengan", "memimpin proyek", "sertifikasi", ...), (2) ambil
 * deretan kata berhuruf kapital sesudahnya sebagai nama, (3) tambahkan perusahaan terkenal bila disebut dalam klaim kerja, (4) buang nama
 * kurang dari 3 karakter atau yang ada di ENTITY_STOP.
 * Kalau diubah: menambah pemicu menangkap lebih banyak klaim tetapi menaikkan peluang false positive; membuang KNOWN_EMPLOYERS membuat
 * "pengalaman di Google" (rekaan) tidak lagi terdeteksi.
 */
/**
 * Calon nama entitas dari pola klaim pengalaman, proyek, dan sertifikasi. Teks yang tidak dikenal tidak
 * langsung dianggap karangan: pemanggil memeriksa terhadap sumber fakta dan konteks lowongan tujuan.
 */
function entityCandidates(text: string): string[] {
  const out = new Set<string>()
  // Pembantu `add`: membersihkan calon nama (buang tanda baca di akhir, buang kata depan di/at/pada/dari di awal, buang awalan "PT "), lalu simpan bila panjangnya 1 sampai 60 karakter. `out` adalah Set, jadi duplikat otomatis hilang.
  const add = (raw: string) => {
    const v = raw.replace(/[.,;:!?)\]}'"]+$/u, '').replace(/^(?:di|at|pada|dari)\s+/i, '').replace(/^PT\s+/, '').trim()
    if (v.length > 0 && v.length <= 60) out.add(v)
  }
  // Pola NAME (flag `u` untuk Unicode): `^\s+` spasi di awal bagian teks sesudah pemicu; `[A-Z][\p{L}0-9&.'’\-]*` kata pertama berawalan huruf
  // kapital (huruf apa pun, angka, &, titik, apostrof lurus/lengkung, tanda hubung); `(?:\s+(?:[A-Z0-9][...]*|&))*` nol atau lebih kata berikutnya
  // yang berawalan kapital atau angka, atau tanda & sendirian. Hasilnya grup 1 = nama.
  // Nama entitas = deret kata berhuruf kapital saja, supaya "Tokopedia sebagai Software Engineer" terbaca "Tokopedia".
  // Kata pemicunya dicocokkan tanpa peduli huruf besar; nama sesudahnya wajib berawalan kapital.
  const NAME = /^\s+([A-Z][\p{L}0-9&.'’\-]*(?:\s+(?:[A-Z0-9][\p{L}0-9&.'’\-]*|&))*)/u
  // Pembantu `after(pemicu, keep)`: untuk setiap kemunculan pemicu (`matchAll` butuh flag `g`) ambil teks sesudahnya (`text.slice(posisi + panjangPemicu)`),
  // cocokkan dengan NAME, dan bila lolos fungsi saring `keep` (bawaan: selalu lolos) tambahkan ke hasil. `(m.index ?? 0)` melindungi dari index tak terisi.
  const after = (trigger: RegExp, keep: (v: string) => boolean = () => true) => {
    for (const m of text.matchAll(trigger)) {
      const n = NAME.exec(text.slice((m.index ?? 0) + m[0].length))
      if (n && keep(n[1])) add(n[1])
    }
  }
  // Pemicu 1: kata "PT" (huruf besar, tanpa flag `i`, dengan `\b` di kedua sisi) untuk badan usaha Indonesia.
  // Hanya PT: "CV" di surat lamaran hampir selalu berarti resume ("CV ATS-friendly"), bukan badan usaha.
  after(/\bPT\b/g)
  // Pemicu 2: frasa klaim kerja Inggris dan Indonesia ("bekerja di", "worked at", "bergabung di/dengan", "magang di", "intern at", "pengalaman di", ...).
  // `intern(?:ed)?` mencakup "intern" dan "interned"; `(?:saya )?` kata "saya" opsional. Flag `giu` = semua kemunculan, tanpa peduli kapital pemicu, Unicode.
  // "bergabung dengan" juga dipakai untuk perusahaan tujuan; nama itu lolos lewat konteks lowongan (allowedContext).
  after(/\b(?:bekerja di|worked at|work at|bergabung di|bergabung dengan|joined|magang di|intern(?:ed)? at|pengalaman (?:saya )?di|experience at)/giu)
  // Pemicu 3: klaim memimpin atau mengerjakan proyek ("memimpin proyek", "led a project", "worked on project"). Nama proyek setelahnya masuk daftar calon.
  after(/\b(?:memimpin proyek|led (?:a )?project|mengelola proyek|worked on project)/giu)
  // Pemicu 4: klaim sertifikasi ("sertifikasi", "sertifikat", "certified in", "certification in"). Fungsi saring (argumen kedua) membuang nama
  // yang memuat standar baku (ISO, SOC, NIST, ITIL, ...) karena itu nama standar, bukan klaim perusahaan atau sertifikasi rekaan.
  // Standar dan sertifikasi berangka (ISO 27001, SOC 2, NIST 800-53) adalah nama sertifikasi, bukan klaim entitas.
  after(/\b(?:sertifikasi|sertifikat|certified in|certification in)/giu, (v) => !/\b(?:ISO|IEC|SOC|PCI|NIST|ITIL|COBIT|TOGAF|PMI|PRINCE2)\b/i.test(v))
  // Perusahaan terkenal diperiksa lewat satu regex per nama (dibangun di dalam loop):
  // `(?:\b(?:bekerja|kerja|magang|intern|pengalaman|karyawan|engineer|worked|working|employee|role)\b[^.\n]{0,30}|(?:^|[.!?]\s*)di\s+)` = kata kerja/klaim kerja
  // lalu sampai 30 karakter bukan titik atau baris baru, ATAU kata "di " di awal kalimat; lalu nama perusahaan (`\b` + hasil escapeRegExp + `\b`); lalu
  // `(?!\s+(?:Sheets|Docs|...))` = negative lookahead yang menolak bila nama diikuti nama produk ("Google Sheets", "Microsoft Teams") karena itu penggunaan
  // alat, bukan pengalaman kerja.
  // Perusahaan terkenal hanya dihitung dalam klaim kerja ("pengalaman di Google", "magang Tokopedia"), bukan setiap
  // sebutan: "lowongan ini saya temukan di LinkedIn" atau "mahir Google Sheets" bukan klaim pengalaman.
  for (const name of KNOWN_EMPLOYERS) {
    const claim = new RegExp(`(?:\\b(?:bekerja|kerja|magang|intern(?:ship)?|pengalaman|karyawan|engineer|worked|working|employee|role)\\b[^.\\n]{0,30}|(?:^|[.!?]\\s*)di\\s+)\\b${escapeRegExp(name)}\\b(?!\\s+(?:Sheets|Docs|Workspace|Cloud|Ads|Analytics|Drive|Teams|Office|Excel))`, 'i')
    if (claim.test(text)) add(name)
  }
  // Penyaring akhir: ubah Set menjadi larik, buang nama yang setelah dinormalisasi kurang dari 3 karakter atau ada di ENTITY_STOP.
  return [...out].filter((v) => {
    const n = normalizeForMatch(v)
    return n.length >= 3 && !ENTITY_STOP.has(n)
  })
}

/**
 * Satu angka metrik yang ditemukan di teks: `raw` bentuk tampilan ("30%", "10x", "5k"), `value` nilai angkanya, `percent` apakah angka persen.
 */
interface NumberToken { raw: string; value: number; percent: boolean }

/**
 * PERCENT_AFTER: regex pada teks SESUDAH angka: spasi opsional lalu `%`, `％` (lebar penuh), atau kata "persen"/"percent"/"per cent". Menandai angka persen.
 */
const PERCENT_AFTER = /^\s*(?:%|％|persen\b|percent\b|per cent\b)/i

/**
 * toValue: mengubah teks angka menjadi number. Dua kasus: (1) bentuk ribuan seperti "1.000", "1,000", atau "1.000.000"
 * (`^\d{1,3}(?:[.,]\d{3})+$`) -> hapus pemisah jadi 1000, 1000, 1000000; (2) selain itu koma dianggap koma desimal Indonesia dan diganti titik ("2,5" -> 2.5).
 * Kasus tepi: "1.500" dibaca seribu lima ratus, bukan 1,5 (mengikuti format Indonesia, kemungkinan alasan desainnya; tidak tercatat di kode).
 */
function toValue(token: string): number {
  let t = token
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(t)) t = t.replace(/[.,]/g, '')
  else t = t.replace(',', '.')
  return Number(t)
}

/**
 * CONNECTORS: kata sambung yang menandai angka pada nomor versi ("React 18 dan ..."). Dipakai di extractMetricNumbers.
 */
const CONNECTORS = new Set(['and', 'dan', 'with', 'using', 'for', 'or', 'atau', 'to', 'untuk', 'dengan', '&', 'in'])

/**
 * extractMetricNumbers: mengambil angka yang berupa klaim capaian (metrik) dari teks dan membuang yang bukan.
 *
 * Parameter: `text`. Nilai kembali: larik NumberToken.
 * Langkah kerja:
 * 1. Bersihkan dulu: samakan semua jenis tanda hubung, lalu hapus email, URL, nomor telepon, tanggal ISO (2024-01-31), pecahan atau skor
 *    (3.79/4.00), dan bulan-tahun (03-2022) karena semuanya mengandung angka yang bukan metrik.
 * 2. Cari semua angka, lalu lewati: angka yang menempel pada huruf di depannya (B2B, v2, COVID-19), angka yang diikuti huruf selain sufiks
 *    x/k/m/b/jt/rb ("3D", "2nd"), nomor urut daftar ("1." atau "2)" di awal baris), tahun 1950 sampai 2100, dan nomor versi atau standar
 *    ("React 18", "WCAG 2.1 AA", "ISO 27001").
 * 3. Tandai persen: angka diikuti %, "persen", "percent", atau rentang seperti "30-40 %" (kedua ujung persen).
 * Efek samping: tidak ada. Kalau diubah: melonggarkan penyaring tahun atau nomor versi membuat "2024" dan "React 18" ditandai sebagai angka karangan;
 * mengetatkannya meloloskan angka rekaan sungguhan.
 */
/** Angka bermakna (metrik) pada teks: tahun, nomor kontak, daftar bernomor, dan nomor versi tidak dihitung. */
function extractMetricNumbers(text: string): NumberToken[] {
  // Rangkaian penghapus (masing-masing diganti spasi): ragam tanda hubung `‐ ‑ ‒ – — −` -> `-`; email; URL dan linkedin.com; nomor telepon (diawali `+angka` atau `0angka`,
  // lalu minimal 6 karakter angka/spasi/kurung/titik/minus, diakhiri angka); tanggal ISO `\d{4}-\d{2}-\d{2}`; pecahan atau skor `\d+(?:[.,]\d+)?/\d+`; bulan-tahun `\d{1,2}[-/]\d{4}`.
  const cleaned = text
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+|linkedin\.com\S*/gi, ' ')
    .replace(/(?:\+\d|\b0\d)[\d\s().-]{6,}\d/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\/\d+\b/g, ' ')
    .replace(/\b\d{1,2}[-/]\d{4}\b/g, ' ')
  const out: NumberToken[] = []
  // Regex angka: satu atau lebih digit, lalu nol atau lebih kelompok "pemisah (titik atau koma) + digit" ("1.000", "2,5"). Dengan flag `g` dan `re.exec(...)` dalam `while`, tiap panggilan
  // mencari kecocokan berikutnya (`re.lastIndex` bergeser otomatis).
  const re = /\d+(?:[.,]\d+)*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(cleaned)) !== null) {
    const raw = m[0]
    const idx = m.index
    // `prev` = karakter tepat sebelum angka (string kosong bila di awal); `rest` = sisa teks sesudah angka.
    const prev = cleaned[idx - 1] ?? ''
    const rest = cleaned.slice(idx + raw.length)
    // Lewati angka yang menempel pada huruf atau garis bawah di depannya (B2B, mp3, v2).
    if (/[\p{L}_]/u.test(prev)) continue
    // Lewati pola "kata-angka" seperti COVID-19 atau ISO-27001: tanda hubung di depan angka dan huruf di depan tanda hubung itu.
    if (/[-‑–]/.test(prev) && /\p{L}/u.test(cleaned[idx - 2] ?? '')) continue
    let tail = ''
    // Angka diikuti huruf: hanya sufiks x, k, m, b, jt, rb (mis. "10x", "5k", "3jt") yang sah sebagai metrik; yang lain ("3D", "2nd") dilewati. `(?![\p{L}])` = bukan diikuti huruf lagi.
    if (/^\p{L}/u.test(rest)) {
      const suffix = rest.match(/^(?:x|k|m|b|jt|rb)(?![\p{L}])/iu)
      if (!suffix) continue
      tail = suffix[0]
    }
    // Posisi awal baris tempat angka berada (`lastIndexOf('\n', idx - 1) + 1`). Angka di awal baris yang diikuti ". " atau ") " adalah nomor urut daftar, bukan metrik.
    const lineStart = cleaned.lastIndexOf('\n', idx - 1) + 1
    if (idx === lineStart && /^[.)]\s/.test(rest)) continue
    const value = toValue(raw)
    if (!Number.isFinite(value)) continue
    // Deteksi persen: PERCENT_AFTER, atau bentuk rentang (angka pertama diikuti "-40 %"). Angka tahun (1950 sampai 2100) yang BUKAN persen dilewati.
    // "30-40 %" adalah rentang persen: kedua ujungnya persen.
    const percent = PERCENT_AFTER.test(rest) || /^-\d+(?:[.,]\d+)?\s*(?:%|persen\b|percent\b)/i.test(rest)
    if (!percent && Number.isInteger(value) && value >= 1950 && value <= 2100) continue
    // Deteksi nomor versi atau standar: `prevWord` = kata tepat sebelum angka. Dilewati bila kata itu berawalan kapital DAN salah satu: seluruhnya kapital (2 huruf atau lebih, mis. "WCAG", "ISO"),
    // tidak ada kata sesudah angka, kata sesudahnya kata sambung (dan, with, ...), atau angka langsung diikuti tanda baca. Contoh: "React 18 dan" dilewati, "memimpin 5 engineer" tetap dihitung.
    if (!percent && !tail) {
      // Nomor versi atau standar ("React 18 dan ...", "WCAG 2.1 AA", "ISO 27001") bukan metrik capaian.
      const prevWord = cleaned.slice(0, idx).match(/([A-Za-z][A-Za-z.+#]*)\s$/)?.[1]
      if (prevWord && /^[A-Z]/.test(prevWord)) {
        const next = rest.match(/^\s*([^\s,.;:)]+)/)?.[1]?.toLowerCase()
        if (/^[A-Z]{2,}$/.test(prevWord) || !next || CONNECTORS.has(next) || /^[,.;:)]/.test(rest)) continue
      }
    }
    // Hasil: `raw` ditampilkan dengan tanda % (bila persen) atau sufiksnya; `value` untuk dibandingkan dengan sumber.
    out.push({ raw: raw + (percent ? '%' : tail), value, percent })
  }
  return out
}

/**
 * allNumbers: semua angka di teks sumber (tanpa saringan metrik), dalam dua Set: `plain` semua nilai, `percent` hanya nilai yang diikuti tanda persen.
 * Dipakai checkGrounding sebagai daftar angka sah. Sengaja memuat tahun, nomor telepon, dll. supaya angka itu tidak salah ditandai bila model mengulangnya dari profil.
 */
function allNumbers(text: string): { plain: Set<number>; percent: Set<number> } {
  const plain = new Set<number>()
  const percent = new Set<number>()
  const re = /\d+(?:[.,]\d+)*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const v = toValue(m[0])
    if (!Number.isFinite(v)) continue
    plain.add(v)
    if (PERCENT_AFTER.test(text.slice(m.index + m[0].length))) percent.add(v)
  }
  return { plain, percent }
}

/**
 * Batas jumlah nilai yang ditampilkan per peringatan (12), supaya pesan di antarmuka tidak terlalu panjang.
 */
const MAX_VALUES = 12

/**
 * makeWarning: membuat satu OutputWarning dari daftar nilai, atau null bila tidak ada yang ditandai.
 * Langkah: (1) trim dan buang kosong, (2) hapus duplikat dengan Set, (3) bila kosong kembalikan null, (4) `values` = 12 pertama, `count` = jumlah unik sebenarnya,
 * `message` = fungsi `message(daftar)` yang diberi nilai digabung "; " (ditambah "; ..." bila lebih dari 12).
 */
function makeWarning(kind: WarningKind, values: string[], message: (list: string) => string): OutputWarning | null {
  const uniq = [...new Set(values.map((v) => v.trim()).filter(Boolean))]
  if (uniq.length === 0) return null
  return { kind, values: uniq.slice(0, MAX_VALUES), count: uniq.length, message: message(uniq.slice(0, MAX_VALUES).join('; ') + (uniq.length > MAX_VALUES ? '; ...' : '')) }
}

/**
 * Regex butir yang artinya "tidak ada" (none, n/a, not provided, tidak ada, ... atau garis minus), supaya "- None" di seksi proyek tidak dianggap nama proyek.
 */
const NONE_ITEM_RE = /^(?:none|n\/a|not (?:provided|specified|available)|tidak (?:ada|tersedia|disebutkan|diberikan)|-+)\.?$/i

/**
 * listItems: mengubah larik baris seksi menjadi larik butir bersih: buang penanda bullet atau nomor di awal (`- • * · ▪` atau `1.`/`1)`), buang `**`, trim,
 * lalu buang butir kosong dan butir "tidak ada".
 */
function listItems(lines: string[]): string[] {
  return lines
    .map((l) => l.replace(/^\s*(?:[-•*·▪]|\d+[.)])\s+/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l && !NONE_ITEM_RE.test(l))
}

/**
 * itemName: mengambil NAMA dari satu butir. Bila ada titik dua, nama = teks sebelum titik dua ("Project X: sistem kasir" -> "Project X"). Bila tidak, nama =
 * teks sebelum pemisah " - ", " – ", " — ", atau " | " pertama. Lalu buang keterangan dalam kurung di ujung ("Sertifikat AWS (2023)" -> "Sertifikat AWS").
 */
function itemName(item: string): string {
  const colon = item.indexOf(':')
  let name = colon > 0 ? item.slice(0, colon) : item.split(/\s[–—-]\s|\s\|\s/)[0]
  name = name.replace(/\s*\([^)]*\)\s*$/, '').trim()
  return name
}

/**
 * checkGrounding: membandingkan keluaran AI dengan fakta profil dan menghasilkan peringatan.
 *
 * Parameter:
 * - `output` = teks CV atau surat yang sudah lolos validator.
 * - `source` = GroundingSource atau string biasa (dibungkus menjadi { text }).
 * - `opts.sections` = true untuk CV (periksa proyek, sertifikasi, perusahaan, institusi per seksi); false untuk surat dan jawaban.
 * - `opts.checkEntities` = true untuk memeriksa nama perusahaan/proyek/sertifikasi yang disebut dalam kalimat (surat).
 * - `opts.allowedContext` = teks tambahan yang sah (judul, perusahaan tujuan, deskripsi lowongan) untuk pemeriksaan entitas.
 * Nilai kembali: larik OutputWarning (kosong bila tidak ada masalah). TIDAK PERNAH menolak.
 * Langkah: (1) angka persen yang tidak ada di sumber -> 'unsupported_percentage'; (2) angka lain yang tidak ada -> 'unsupported_number';
 * (3) bila checkEntities: nama entitas di surat yang tidak ada di sumber atau konteks lowongan -> 'unsupported_entity'; (4) bila sections: proyek ->
 * 'unsupported_project', sertifikasi -> 'unsupported_certification', baris pengalaman "A | B | ..." -> 'unsupported_employer', baris pendidikan -> 'unsupported_institution'.
 * Efek samping: tidak ada. Kalau diubah: mengubah `sections: false` pada pemanggil surat menjadi true membuat judul surat dibaca sebagai seksi CV (hasil tidak bermakna).
 */
/**
 * Bandingkan keluaran dengan fakta sumber. Hasilnya peringatan (bukan penolakan): angka dan persen yang tidak ada
 * di profil, serta pada CV juga proyek, sertifikasi, perusahaan, dan institusi yang tidak ada di profil.
 * `sections: false` dipakai untuk surat lamaran (hanya angka dan persen).
 */
export function checkGrounding(output: string, source: GroundingSource | string, opts: { sections?: boolean; checkEntities?: boolean; allowedContext?: string } = {}): OutputWarning[] {
  // `typeof source === 'string' ? { text: source } : source`: terima dua bentuk argumen; string biasa dibungkus menjadi objek.
  const src: GroundingSource = typeof source === 'string' ? { text: source } : source
  const warnings: OutputWarning[] = []
  // `push` menambahkan peringatan ke daftar hanya bila bukan null (makeWarning mengembalikan null untuk daftar kosong).
  const push = (w: OutputWarning | null) => { if (w) warnings.push(w) }
  // Destructuring dua Set dari allNumbers. Baris berikutnya menambahkan `extraNumbers` ke Set `plain` (`?? []` aman bila tidak ada).
  const { plain, percent } = allNumbers(src.text)
  for (const n of src.extraNumbers ?? []) plain.add(n)

  const tokens = extractMetricNumbers(output)
  // Angka persen di keluaran yang nilainya tidak ada di himpunan persen sumber. Catatan: angka "30" biasa di profil TIDAK mengesahkan "30%"; harus tertulis sebagai persen juga.
  push(makeWarning('unsupported_percentage', tokens.filter((t) => t.percent && !percent.has(t.value)).map((t) => t.raw),
    (l) => `Angka persen ini tidak ada di profilmu: ${l}. Hapus atau ganti dengan angka yang benar sebelum mengirim.`))
  // Angka non-persen yang nilainya tidak ada di himpunan angka sumber (termasuk angka turunan dari extraNumbers).
  push(makeWarning('unsupported_number', tokens.filter((t) => !t.percent && !plain.has(t.value)).map((t) => t.raw),
    (l) => `Angka ini tidak ditemukan di profilmu: ${l}. Periksa kebenarannya sebelum mengirim.`))

  // Pemeriksaan entitas untuk surat: `allowNorm` = gabungan teks sumber, daftar perusahaan, daftar institusi, dan konteks lowongan, dinormalisasi. Entitas
  // dianggap sah bila seluruh namanya ada di situ, ATAU kata pertamanya (minimal 3 huruf) ada ("Datadog Indonesia" lolos bila "Datadog" ada di lowongan).
  if (opts.checkEntities) {
    const allowNorm = normalizeForMatch([
      src.text,
      ...(src.employers ?? []),
      ...(src.institutions ?? []),
      opts.allowedContext ?? '',
    ].join(' '))
    // Cukup kata pertama yang cocok ("Datadog Indonesia" lolos bila "Datadog" ada di profil atau konteks lowongan).
    const unsupported = entityCandidates(output).filter((name) => {
      if (containsPhrase(allowNorm, name)) return false
      const first = name.split(/\s+/)[0] ?? ''
      return !(normalizeForMatch(first).length >= 3 && containsPhrase(allowNorm, first))
    })
    push(makeWarning('unsupported_entity', unsupported,
      (l) => `Perusahaan, proyek, atau sertifikasi ini tidak ada di profilmu: ${l}. Hapus bila bukan milikmu.`))
  }

  // Pemeriksaan per seksi untuk CV. `srcNorm` = teks sumber ternormalisasi. `candidates(names, phrase)` = apakah ada nama yang terkandung dalam frasa atau sebaliknya
  // (pencocokan dua arah, agar "Universitas Kristen Duta Wacana" cocok dengan "UKDW Yogyakarta" hanya bila salah satu memuat yang lain secara utuh).
  if (opts.sections) {
    const srcNorm = normalizeForMatch(src.text)
    const sections = parseCvSections(output)
    const candidates = (names: string[] | undefined, phrase: string) =>
      (names ?? []).some((n) => containsPhrase(normalizeForMatch(phrase), n) || containsPhrase(normalizeForMatch(n), phrase))

    // Untuk seksi proyek atau sertifikasi: ambil butir, hitung namanya, simpan yang nama maupun butir utuhnya TIDAK ditemukan di teks sumber; hasilnya daftar nama.
    const unsupported = (key: 'projects' | 'certifications') =>
      listItems(sections.get(key) ?? []).filter((item) => {
        const name = itemName(item)
        return !(containsPhrase(srcNorm, name) || containsPhrase(srcNorm, item))
      }).map(itemName)
    push(makeWarning('unsupported_project', unsupported('projects'),
      (l) => `Proyek ini tidak ada di profilmu: ${l}. Hapus bila bukan pengalamanmu.`))
    push(makeWarning('unsupported_certification', unsupported('certifications'),
      (l) => `Sertifikasi atau penghargaan ini tidak ada di profilmu: ${l}. Hapus bila bukan milikmu.`))

    // Pemeriksaan perusahaan di seksi Pengalaman: baris berbentuk "Peran | Perusahaan | Kota | Tanggal" (minimal 3 kolom dipisah `|`, setelah `**` dibuang).
    // Dua kolom pertama diuji: sah bila salah satunya cocok dengan daftar perusahaan sumber (bila daftar ada) atau, bila daftar kosong, ada di teks sumber.
    // Yang tidak cocok dicatat memakai kolom kedua (`fields[1]`).
    // Judul pengalaman berbentuk "Peran | Perusahaan | Kota | Tanggal" (atau urutan terbalik). Bila daftar
    // perusahaan sumber ada, hanya daftar itu yang dipakai (nama peran bisa kebetulan ada di teks sumber).
    const employers: string[] = []
    const known = src.employers && src.employers.length > 0 ? src.employers : null
    for (const line of sections.get('experience') ?? []) {
      const fields = line.replace(/\*\*/g, '').split('|').map((f) => f.trim())
      if (fields.length < 3) continue
      const ok = fields.slice(0, 2).some((f) => f && (known ? candidates(known, f) : containsPhrase(srcNorm, f)))
      if (!ok) employers.push(fields[1])
    }
    push(makeWarning('unsupported_employer', employers,
      (l) => `Perusahaan ini tidak ada di riwayat kerjamu: ${l}. Perbaiki atau hapus.`))

    // Pemeriksaan institusi di seksi Pendidikan: baris dengan minimal 2 kolom "|" dan satu kolom yang mengandung kata institusi (universitas, university,
    // institut, politeknik, sekolah tinggi, akademi, college, school, dst.). Ditandai bila tidak ada di teks sumber dan tidak cocok dengan daftar institusi.
    const institutions: string[] = []
    const INSTITUTION_RE = /(?:universitas|university|institut|institute|politeknik|polytechnic|sekolah tinggi|akademi|college|school)/i
    for (const line of sections.get('education') ?? []) {
      const fields = line.replace(/\*\*/g, '').split('|').map((f) => f.trim())
      if (fields.length < 2) continue
      const inst = fields.find((f) => INSTITUTION_RE.test(f))
      if (inst && !containsPhrase(srcNorm, inst) && !candidates(src.institutions, inst)) institutions.push(inst)
    }
    push(makeWarning('unsupported_institution', institutions,
      (l) => `Institusi ini tidak ada di data pendidikanmu: ${l}. Perbaiki atau hapus.`))
  }
  return warnings
}

/**
 * formatWarningsText: mengubah daftar peringatan menjadi satu teks ("Periksa sebelum dikirim:" lalu satu butir "- pesan" per baris).
 * Kosong bila tidak ada peringatan. Catatan: komentar lama menyebut kolom ai_notes. Pencarian menunjukkan fungsi ini TIDAK dipanggil dari
 * api/ atau services/ backend; pemakainya Edge Function generate-application di frontend (variabel `warningText`) dan tests/ai-output-guard.test.ts.
 */
/** Susun peringatan menjadi teks catatan pendek (dipakai untuk kolom ai_notes dan pesan di antarmuka). */
export function formatWarningsText(warnings: OutputWarning[]): string {
  if (warnings.length === 0) return ''
  return `Periksa sebelum dikirim:\n${warnings.map((w) => `- ${w.message}`).join('\n')}`
}

// ───────────────────────────────────────────────────────────── penerimaan keluaran (dipakai rantai model)

/**
 * acceptCv: keputusan akhir untuk CV hasil model.
 *
 * Parameter: `raw` = jawaban mentah model; `opts` = ValidateCvOptions. Nilai kembali: AcceptOutcome.
 * Langkah: (1) sanitizeCv(raw) membersihkan, (2) validateCv memeriksa, (3) bila tidak valid -> { ok: false, reasons } sehingga rantai model lanjut ke model berikutnya,
 * (4) bila valid -> { ok: true, text, warnings, repaired }.
 * Catatan: `warnings` selalu kosong untuk CV karena validateCv tidak menghasilkan peringatan; peringatan dasar fakta dihitung terpisah oleh checkGrounding
 * di AIPipelineService.generateCV. Dipanggil dari callback `accept` di generateCV (sesudah fillContactTokens).
 * Kalau diubah: mengembalikan ok: true tanpa memeriksa valid membuat CV rantai pikir tersimpan sebagai berhasil (masalah yang menjadi alasan file ini dibuat).
 */
/** Terima atau tolak jawaban model untuk CV. Penolakan membuat rantai model mencoba model berikutnya. */
export function acceptCv(raw: string, opts: ValidateCvOptions = {}): AcceptOutcome {
  const s = sanitizeCv(raw)
  const v = validateCv(s.text, opts)
  if (!v.valid) return { ok: false, reasons: v.reasons }
  return { ok: true, text: s.text, warnings: v.warnings, repaired: s.repaired }
}

/**
 * acceptCoverLetter: keputusan akhir untuk surat lamaran hasil model.
 *
 * Parameter: `raw` = jawaban mentah; `opts` = ValidateLetterOptions. Nilai kembali: AcceptOutcome.
 * Langkah: (1) sanitizeLetter, (2) validateCoverLetter, (3) tidak valid -> { ok: false, reasons }, (4) valid tetapi ada peringatan 'language_mismatch' ->
 * { ok: false, reasons: ['language_mismatch'], fallbackText } (kegagalan LUNAK: rantai mencoba model lain, tetapi teks ini disimpan sebagai cadangan di
 * `state.soft` pipeline dan dipakai bila tidak ada model yang lebih baik), (5) selain itu { ok: true, ... }.
 * Kalau diubah: bila cabang language_mismatch dibuang, surat berbahasa salah diterima langsung tanpa mencoba model lain.
 */
export function acceptCoverLetter(raw: string, opts: ValidateLetterOptions = {}): AcceptOutcome {
  const s = sanitizeLetter(raw)
  const v = validateCoverLetter(s.text, opts)
  if (!v.valid) return { ok: false, reasons: v.reasons }
  if (v.warnings.some((w) => w.kind === 'language_mismatch')) {
    return { ok: false, reasons: ['language_mismatch'], fallbackText: s.text }
  }
  return { ok: true, text: s.text, warnings: v.warnings, repaired: s.repaired }
}

/**
 * SCORE_KEYS: lima nama skor yang diminta prompt evaluateCV (OVERALL_SCORE dan empat skor kategori). Dipakai acceptEvaluation.
 */
const SCORE_KEYS = ['OVERALL_SCORE', 'ATS_COMPATIBILITY_SCORE', 'KEYWORD_MATCH_SCORE', 'CONTENT_QUALITY_SCORE', 'FORMATTING_SCORE']

/**
 * acceptEvaluation: keputusan terima atau tolak untuk laporan penilaian CV.
 *
 * Parameter: `raw` = jawaban mentah model. Nilai kembali: AcceptOutcome (ok: false dengan 'empty' atau 'evaluation_unparseable').
 * Langkah: (1) stripReasoning, (2) kosong -> ditolak, (3) cari tiap kunci skor lewat regex `KUNCI\s*:\s*\[?\d+` (titik dua, spasi opsional, kurung siku opsional,
 * lalu angka), tanpa peduli kapital, (4) wajib ada OVERALL_SCORE dan total sedikitnya 4 dari 5 kunci terbaca (= skor keseluruhan + minimal tiga skor lain).
 * Efek samping: tidak ada. Kalau diubah: menurunkan syarat 4 menjadi 1 membuat jawaban yang hanya memuat satu skor diterima, dan evaluateCV menggantinya dengan skor bawaan 50 untuk kunci yang hilang.
 */
/** Laporan penilaian CV dianggap sah bila skor keseluruhan dan sedikitnya tiga skor lain terbaca. */
export function acceptEvaluation(raw: string): AcceptOutcome {
  const r = stripReasoning(raw)
  if (!r.text) return { ok: false, reasons: ['empty'] }
  // `new RegExp(...)` dibuat per kunci karena pola memuat variabel. Backslash ditulis dua kali (`\\s`) di dalam string template.
  const found = SCORE_KEYS.filter((k) => new RegExp(`${k}\\s*:\\s*\\[?\\d+`, 'i').test(r.text))
  if (!found.includes('OVERALL_SCORE') || found.length < 4) return { ok: false, reasons: ['evaluation_unparseable'] }
  return { ok: true, text: r.text, warnings: [], repaired: r.removed ? ['reasoning_removed'] : [] }
}
