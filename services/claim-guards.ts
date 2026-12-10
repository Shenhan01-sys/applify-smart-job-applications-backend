/**
 * claim-guards.ts: penjaga klaim deterministik untuk teks buatan model AI (surat lamaran, strategi, jawaban formulir teks bebas).
 *
 * PERAN FILE
 * Prompt AI sudah melarang karangan, tetapi model tetap kadang menulis klaim yang tidak didukung data pengguna. File ini memeriksa HASIL tulisan model dengan kode biasa (regex dan aturan), tanpa memanggil model lagi. Empat jenis klaim dijaga: (1) kemahiran bahasa ("I am fluent in English" padahal English tingkat 3 dari 5), (2) tahun penghargaan atau publikasi, (3) IPK (nilai IPK yang tidak ada di data pendidikan, dan syarat IPK lowongan yang disajikan seolah klaim kandidat), (4) pernyataan "tidak ada di profil" untuk data yang justru ada. Klaim yang bisa ditulis ulang dengan aman (kemahiran bahasa, lama pengalaman teknis, gelar yang masih ditempuh) diperbaiki otomatis oleh `applyClaimGuards`; sisanya dilaporkan sebagai pelanggaran supaya pemanggil menolak atau membuat ulang teks. Fungsinya murni: tanpa impor, tanpa jaringan, tanpa database.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: api/routes/ai.ts, services/ai-pipeline.service.ts (surat dan jawaban), services/essay-grounding.ts, services/extension-planner.ts, services/approval-answers.service.ts, services/approval-regenerate.service.ts.
 * - Worker: worker/src/lib/ai.ts, essayGrounding.ts, claimFacts.ts, dan handlers/apply.ts.
 * - Edge Function (Deno): supabase/functions/generate-application/index.ts dan _shared/letter-claims.ts.
 * - Berkas ini tidak memanggil file lain (satu-satunya "dependensi" adalah data yang dikirim pemanggil lewat `ClaimFacts`).
 *
 * SALINAN (TIGA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/claim-guards.ts   (sumber kebenaran)
 *   2. worker/src/lib/claimGuards.ts      (nama berkas camelCase di worker)
 *   3. applify-smart-job-applications/supabase/functions/_shared/claim-guards.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Node di Railway), worker (Playwright, repositori sendiri), dan Edge Function (Deno di server Supabase) dideploy sebagai tiga paket terpisah dan tidak bisa saling mengimpor berkas dari folder lain. Karena itu berkas dibuat murni (tanpa impor, tanpa API Deno, Node, atau browser) lalu disalin. Tes yang menjaga: backend/tests/claim-guards.test.ts (salinan Edge Function identik), worker/tests/claim-guards-parity.test.ts (salinan worker identik; fixture g1-honesty-rows.json dan uat062-team-online-answers.json juga dibandingkan), dan tes perilaku di backend/tests (claim-guards, uat064-claim-guards, essay-grounding-g1) serta worker/tests. Ubah di backend lalu salin ke dua tempat lain.
 * Catatan: komentar lama di bawah (tepat sesudah baris-baris STATUS) hanya menyebut salinan Edge Function; salinan worker ikut ada sejak REQ-071 (tes paritas worker) dan sama persis. Berkas ini juga berstatus BEKU pada bagian yang berpenanda STATUS UAT-064 di bawah: jangan diubah kecuali tugasnya menyebut file ini.
 *
 * ANALOGI LARAVEL
 * Mirip kelas Validator/Rule yang memeriksa hasil keluaran (bukan input pengguna): sekumpulan aturan dijalankan per kalimat, mengembalikan daftar pelanggaran dengan kode dan pesan, dan beberapa di antaranya punya "auto-fix" (rewrite).
 *
 * DAFTAR ISI
 * - Tipe: LanguageFact, GpaFact, AchievementYearFact, ClaimFacts, ClaimGuardKind, ClaimGuardViolation.
 * - Pembantu teks: norm, esc, SENTENCE_SPLIT.
 * - Bagian 1, kemahiran bahasa: LANGUAGE_ALIASES dan regex turunannya, languageKeyOf, languageFactsFromRows, languagePromptLines, langMatches, languageViolations, rewriteLanguageOverclaims.
 * - Bagian 2, tahun penghargaan: canonicalAchievementYear, withCanonicalAchievementYears, achievementYearFacts, achievementViolations.
 * - Bagian 3, IPK dan "tidak ada di profil": gpaFactsFromRows, educationPromptLines, gpaViolations, missingFactViolations.
 * - Gabungan: findClaimGuardViolations, applyClaimGuards, dropViolatingSentences, experienceFacts, buildClaimFacts, claimGuardRules, violationCodes.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak cukup dengan prompt "jangan mengarang"? Model tidak selalu patuh. Penjaga ini memeriksa hasilnya dengan kode yang deterministik dan murah (tanpa panggilan model), jadi pelanggaran yang sudah pernah terjadi pada uji nyata (3 sampai 4 Desember 2026) pasti tertangkap lagi.
 * 2. Bagaimana tingkat bahasa dinilai? Skala 1 sampai 5 dari profil: 5 penutur asli atau fasih, 4 fasih atau profesional, 3 kerja atau menengah, 1 sampai 2 dasar. Klaim "native" butuh tingkat 5, "fluent" butuh 4, "working/intermediate" butuh 3 (konstanta REQUIRED_LEVEL).
 * 3. Kenapa "Minimum GPA 3.25" di surat tidak ditandai? Itu syarat lowongan, bukan klaim kandidat. `REQUIREMENT_BEFORE` dan `REQUIREMENT_AFTER` mengenali kata syarat di sekitar angka dan melewatinya.
 * 4. Apa beda "ditulis ulang" dan "dilaporkan"? Hanya bentuk sederhana yang aman ditulis ulang otomatis (mis. "I am fluent in English and Indonesian"). Bentuk lain tidak diutak-atik; `findClaimGuardViolations` melaporkannya, dan pemanggil menolak atau membuat ulang teksnya.
 * 5. Kenapa pemeriksaan dilewati bila datanya `null`? `null` berarti pemanggil tidak punya data itu, jadi tidak ada dasar untuk menyalahkan; larik kosong berarti datanya ADA tetapi kosong (klaim apa pun tentangnya tidak berdasar).
 */

// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS UAT-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// Penjaga klaim deterministik untuk teks buatan model (surat lamaran, strategi, jawaban formulir teks bebas).
//
// REQ-071 G1, kejujuran isi AI. Prompt melarang karangan, tetapi model tetap menulis klaim yang tidak didukung data
// pengguna. Empat kasus nyata dari UAT 3 sampai 4 Desember 2026 ditangkap di kode, tanpa panggilan model:
//   1. Kemahiran bahasa (UAT-060): "I am fluent in English and Indonesian" untuk English tingkat 3 dari 5. Skala:
//      5 = penutur asli atau fasih, 4 = fasih atau profesional, 3 = kerja atau menengah, 1 sampai 2 = dasar.
//   2. Tahun penghargaan atau publikasi (BL-025): surat menulis "ICIC-APTIKOM, 2025" padahal makalahnya ICIC-APTIKOM 2026.
//      Penyebabnya `achievement_date` 2025-01-01 (tanggal isian), sementara tahun yang benar tertulis di deskripsi.
//   3. IPK (UAT-025): strategi menulis IPK 3.25 (syarat lowongan) seolah klaim kandidat, dan menyatakan IPK serta status
//      mahasiswa "tidak ada di profil" padahal tabel `education` memuatnya.
//   4. Pernyataan "tidak ada di profil" untuk fakta yang justru ada (pendidikan, IPK, bahasa).
//
// Berkas ini murni: tanpa impor, tanpa API Deno, Node, atau browser. Salinannya yang identik ada di
// applify-smart-job-applications/supabase/functions/_shared/claim-guards.ts (Edge Function generate-application, Deno);
// tests/claim-guards.test.ts memeriksa keduanya sama. Ubah di sini lalu salin.

/**
 * LanguageFact: satu bahasa yang dikuasai pengguna, hasil `languageFactsFromRows`.
 *
 *   - name: nama seperti di profil ("English").
 *   - key: kunci baku huruf kecil ("english"), dari `languageKeyOf`.
 *   - level: 1 sampai 5 (baris tanpa tingkat dianggap 3).
 */
export interface LanguageFact {
  /** Nama seperti di profil ("English"). */
  name: string
  /** Kunci baku ("english"). */
  key: string
  /** 1 sampai 5. Baris tanpa tingkat dianggap 3 (menengah). */
  level: number
}

/**
 * GpaFact: satu IPK dari tabel `education`. `value` = nilai IPK, `scale` = skala maksimalnya (4 bila tidak diisi).
 */
export interface GpaFact {
  // Nilai IPK angka (mis. 3.2).
  value: number
  // Skala IPK (mis. 4 atau 5), supaya "3.2 dari 4" bisa dibedakan dari "3.2 dari 5".
  scale: number
}

/**
 * AchievementYearFact: tahun resmi satu penghargaan atau publikasi, dipakai untuk memeriksa tahun yang ditulis model.
 *
 *   - title: judul penghargaan.
 *   - year: tahun yang dipakai surat (lihat `canonicalAchievementYear`).
 *   - keys: frasa penanda (huruf kecil, tanpa tanda baca) untuk mengenali penghargaan itu di teks: nama penyelenggara dan judul tanpa tahun.
 */
export interface AchievementYearFact {
  // Judul penghargaan seperti di profil.
  title: string
  /** Tahun yang dipakai surat: tahun di judul, tahun di deskripsi di samping nama penyelenggara, lalu tahun tanggal. */
  year: string
  /** Frasa (huruf kecil, tanpa tanda baca) yang menandai penghargaan ini di teks. */
  keys: string[]
}

/**
 * ClaimFacts: paket fakta tentang pengguna yang boleh dijadikan dasar klaim.
 *
 * Aturan nilai: `null` atau tidak diisi = datanya tidak tersedia bagi pemanggil, jadi pemeriksaannya dilewati. Larik kosong = datanya ada tetapi kosong, sehingga klaim apa pun tentangnya dianggap tidak berdasar. Tanda `?` setelah nama kolom berarti kolom itu opsional.
 *
 *   - experience: total tahun kerja dan tahun kerja teknis.
 *   - currentDegrees: gelar yang masih ditempuh (dasar menulis ulang "I hold" menjadi "I am currently pursuing").
 *   - languages, gpa, achievements: fakta tiap bagian.
 *   - hasEducation: ada baris pendidikan di profil.
 */
/**
 * Data yang boleh dijadikan dasar klaim. `null` atau tidak diisi = data itu tidak tersedia bagi pemanggil, jadi
 * pemeriksaannya dilewati. Larik kosong = datanya ada tetapi kosong (klaim apa pun tentangnya tidak berdasar).
 */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export interface ClaimFacts {
  // Pengalaman terverifikasi: total tahun dan tahun relevan, atau null bila tidak ada.
  experience?: { totalYears: number; relevantYears: number } | null
  // Gelar yang sedang ditempuh (untuk klaim pendidikan), atau null.
  currentDegrees?: string[] | null
  // Daftar bahasa dan tingkatnya (dari `user_skills`), atau null.
  languages?: LanguageFact[] | null
  // Daftar IPK dari tabel pendidikan, atau null.
  gpa?: GpaFact[] | null
  // Daftar fakta tahun penghargaan, atau null.
  achievements?: AchievementYearFact[] | null
  /** Ada baris pendidikan di profil (dasar pemeriksaan pernyataan "tidak ada di profil"). */
  hasEducation?: boolean
}

/**
 * ClaimGuardKind: jenis pelanggaran (tipe gabungan literal): 'language_level' (kemahiran bahasa melebihi profil), 'gpa' (IPK tidak cocok), 'achievement_year' (tahun penghargaan berbeda), 'missing_fact' (menyatakan data tidak ada padahal ada).
 */
export type ClaimGuardKind = 'language_level' | 'gpa' | 'achievement_year' | 'missing_fact'

/**
 * ClaimGuardViolation: satu pelanggaran yang ditemukan.
 *
 *   - kind: jenisnya (ClaimGuardKind).
 *   - sentence: kalimat lengkap yang melanggar, seperti di teks.
 *   - claim: bagian yang diklaim ("fluent in English", "3.25").
 *   - code: kode alasan pendek, mis. `language:english:fluent`, `gpa:3.25`.
 *   - message: penjelasan singkat (bahasa Indonesia) untuk catatan ke pengguna.
 */
export interface ClaimGuardViolation {
  // Jenis pelanggaran: `language_level`, `gpa`, `achievement_year`, atau `missing_fact`.
  kind: ClaimGuardKind
  /** Kalimat lengkap seperti di teks. */
  sentence: string
  /** Bagian yang diklaim: "fluent in English", "3.25", "ICIC-APTIKOM 2025". */
  claim: string
  /** Kode alasan pendek, mis. `language:english:fluent`, `gpa:3.25`, `achievement_year:icic aptikom:2025`. */
  code: string
  /** Penjelasan singkat (Bahasa Indonesia) untuk catatan ke pengguna. */
  message: string
}

/**
 * norm: menyeragamkan teks untuk pembandingan: `normalize('NFKC')` (bentuk karakter Unicode baku), huruf kecil, setiap deretan karakter yang BUKAN huruf atau angka (`[^\p{L}\p{N}]+` dengan flag `gu`: g = semua, u = Unicode) diganti satu spasi, lalu `trim()`. Hasilnya, "ICIC-APTIKOM" dan "icic aptikom" menjadi sama.
 */
const norm = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/**
 * esc: meng-escape karakter khusus regex di dalam teks (titik, bintang, tanda tanya, kurung, dan sebagainya) dengan menambahkan backslash di depannya (`\\$&` = backslash lalu teks yang cocok). Dipakai sebelum teks bebas (nama penyelenggara, nama gelar) disisipkan ke dalam `new RegExp(...)`.
 */
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * SENTENCE_SPLIT: pemisah kalimat untuk `String.split`. Pola `(?<=[.!?])\s+` = spasi yang didahului titik, tanda seru, atau tanda tanya (lookbehind, tandanya tetap menempel pada kalimat); `|\n+` = atau satu baris baru atau lebih.
 */
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/

// ───────────────────────────────────────────────────────────── 1. kemahiran bahasa

/**
 * LANGUAGE_ALIASES: kamus bahasa: pasangan [kunci baku, daftar nama dan alias]. Mis. ['mandarin', ['mandarin', 'chinese', 'tionghoa', ...]] berarti semua nama itu dianggap bahasa yang sama. Tipe `ReadonlyArray<readonly [string, readonly string[]]>` = larik baca-saja berisi tuple baca-saja.
 *
 * Kalau diubah: menambah bahasa atau alias memperluas jangkauan pemeriksaan. Alias yang ambigu (mis. "arab" sebagai bahasa dan sebagai kata lain) bisa memicu pelanggaran palsu.
 */
const LANGUAGE_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['english', ['english', 'inggris', 'bahasa inggris']], // Inggris dan padanan Indonesia
  ['indonesian', ['indonesian', 'bahasa indonesia', 'indonesia']], // Indonesia
  ['mandarin', ['mandarin', 'chinese', 'bahasa mandarin', 'tionghoa', 'cina', 'bahasa cina', 'putonghua']], // Mandarin, Chinese, tionghoa, cina, putonghua
  ['japanese', ['japanese', 'jepang', 'bahasa jepang']], // Jepang
  ['korean', ['korean', 'korea', 'bahasa korea']], // Korea
  ['german', ['german', 'jerman', 'bahasa jerman']], // Jerman
  ['french', ['french', 'prancis', 'perancis', 'bahasa prancis']], // Prancis atau perancis
  ['spanish', ['spanish', 'spanyol', 'bahasa spanyol']], // Spanyol
  ['arabic', ['arabic', 'arab', 'bahasa arab']], // Arab
  ['dutch', ['dutch', 'belanda', 'bahasa belanda']], // Belanda
  ['javanese', ['javanese', 'jawa', 'bahasa jawa']], // Jawa
  ['malay', ['malay', 'melayu', 'bahasa melayu']], // Melayu
  ['hindi', ['hindi']], // Hindi
  ['thai', ['thai']], // Thai
  ['russian', ['russian', 'rusia']], // Rusia
  ['portuguese', ['portuguese', 'portugis']], // Portugis
  ['italian', ['italian', 'italia']], // Italia
  ['vietnamese', ['vietnamese']], // Vietnam
]

/**
 * ALIASES_LONGEST_FIRST: daftar [nama, kunci] hasil `flatMap` (meratakan) LANGUAGE_ALIASES, diurutkan dari nama terpanjang. Urutan ini penting karena regex alternatif memilih cabang pertama yang cocok: "bahasa inggris" harus dicoba sebelum "inggris". `as const` pada `[n, key] as const` menjaga tipenya sebagai tuple, bukan larik biasa.
 */
const ALIASES_LONGEST_FIRST = LANGUAGE_ALIASES.flatMap(([key, names]) => names.map((n) => [n, key] as const)).sort((a, b) => b[0].length - a[0].length)
/**
 * ALIAS_TO_KEY: kamus (Map) dari nama atau alias ke kunci baku bahasa. Dipakai `languageKeyOf`.
 */
const ALIAS_TO_KEY = new Map<string, string>(ALIASES_LONGEST_FIRST.map(([n, k]) => [n, k]))
/**
 * LANG_ALT: potongan pola regex (string): semua nama bahasa digabung dengan `|` (atau), sudah di-escape dan spasinya diganti `\s+` supaya "bahasa  inggris" dengan spasi ganda tetap cocok. Backslash ditulis dua kali (`'\\s+'`) karena berada di dalam string biasa.
 */
const LANG_ALT = ALIASES_LONGEST_FIRST.map(([n]) => esc(n).replace(/ /g, '\\s+')).join('|')
/**
 * LANG_SEP: potongan pola pemisah antar bahasa dalam satu daftar: koma, "&", atau garis miring (boleh diikuti "and/dan"), atau kata penghubung and, dan, or, atau, serta, plus. Cocok untuk "English, Indonesian and Japanese".
 */
const LANG_SEP = '(?:\\s*[,&/]\\s*(?:(?:and|dan)\\s+)?|\\s+(?:and|dan|or|atau|serta|plus)\\s+)'
/**
 * LANG_LIST: pola satu daftar bahasa: satu bahasa, lalu nol atau lebih pasangan (pemisah + bahasa). `(?![\p{L}])` = tidak boleh diikuti huruf, jadi "English" tidak cocok sebagai awal kata "Englishman".
 */
const LANG_LIST = `(?:${LANG_ALT})(?![\\p{L}])(?:${LANG_SEP}(?:${LANG_ALT})(?![\\p{L}]))*`

/**
 * Tiga kumpulan kata klaim kemahiran (dalam bentuk string pola regex):
 *   - NATIVE_SRC: penutur asli (native, bilingual, mother tongue, penutur asli, bahasa ibu, dwibahasa).
 *   - WORKING_SRC: kemahiran kerja atau menengah (working proficiency, intermediate, conversational, cukup lancar, menengah).
 *   - FLUENT_SRC: fasih atau mahir (fluent, proficient, advanced, excellent command, mahir, fasih, lancar). Lookbehind negatif `(?<!basic\s|limited\s|...)proficiency` membuat "basic proficiency" TIDAK dianggap klaim fasih.
 * CLAIM_SRC menggabungkan ketiganya.
 */
const NATIVE_SRC = 'near-native|native(?:-level)?|natively|mother[- ]tongue|bilingual|penutur\\s+asli|bahasa\\s+ibu|dwibahasa'
// Pola kata "working" (kemahiran kerja menengah) dalam Inggris dan Indonesia:
const WORKING_SRC =
  // working proficiency, working knowledge, intermediate, conversational, cukup lancar, menengah, dan sejenisnya.
  'professional\\s+working\\s+proficiency|working\\s+proficiency|working\\s+knowledge|limited\\s+working|intermediate|conversational|comfortable\\s+working|cukup\\s+(?:lancar|mahir|fasih)|menengah'
// Pola kata "fluent" (mahir):
const FLUENT_SRC =
  // fluent, proficient, advanced, excellent command, full professional, dan sejenisnya (kata "proficiency" yang didahului basic, limited, elementary, beginner, minimal, atau working dikecualikan lewat lookbehind negatif).
  'fluent(?:ly)?|fluency|proficient(?:ly)?|(?<!basic\\s|limited\\s|elementary\\s|beginner\\s|minimal\\s|working\\s)proficiency|advanced|excellent\\s+command|strong\\s+command|full\\s+professional|professional[- ]level|business[- ]level|mahir|fasih|lancar'
// Gabungan tiga kelompok pola (working, native, fluent) dalam satu alternatif regex.
const CLAIM_SRC = `${WORKING_SRC}|${NATIVE_SRC}|${FLUENT_SRC}`

/**
 * NATIVE_RE dan WORKING_RE: regex berjangkar penuh (`^...$`, flag `iu`) untuk menggolongkan satu kata klaim: bila seluruh teks klaim cocok NATIVE_SRC maka 'native', bila cocok WORKING_SRC maka 'working', selain itu dianggap 'fluent' (lihat `claimClass`).
 */
const NATIVE_RE = new RegExp(`^(?:${NATIVE_SRC})$`, 'iu')
// `WORKING_RE`: cocok bila SELURUH klaim adalah kata kemahiran kerja (anchored `^...$`), flag `iu` (tak peka huruf, unicode).
const WORKING_RE = new RegExp(`^(?:${WORKING_SRC})$`, 'iu')
/**
 * ID_CLAIM_RE: apakah kata klaim berbahasa Indonesia (berawalan mahir, fasih, lancar, penutur, dwibahasa, bahasa, cukup, atau menengah). Dipakai `rewriteLanguageOverclaims` untuk memilih kalimat pengganti dalam bahasa yang sama.
 */
const ID_CLAIM_RE = /^(?:mahir|fasih|lancar|penutur|dwibahasa|bahasa|cukup|menengah)/i

/**
 * ClaimClass dan claimClass: tiga golongan klaim kemahiran ('native', 'fluent', 'working'). `claimClass(claim)` menentukan golongan dari teks klaim memakai NATIVE_RE lalu WORKING_RE (ternary bersarang), sisanya 'fluent'.
 */
type ClaimClass = 'native' | 'fluent' | 'working'
// Klasifikasi klaim: native bila cocok pola native; working bila cocok pola working; selain itu fluent (ternary bersarang).
const claimClass = (claim: string): ClaimClass => (NATIVE_RE.test(claim.trim()) ? 'native' : WORKING_RE.test(claim.trim()) ? 'working' : 'fluent')
/** Tingkat paling rendah (dari 5) yang membenarkan klaim kelas itu. */
// Tabel ambang: klaim 'native' butuh tingkat 5, 'fluent' butuh 4, 'working' butuh 3. Kalau diubah: menurunkan angka melonggarkan penjagaan (mis. 'fluent' cukup tingkat 3), menaikkannya mengetatkan.
const REQUIRED_LEVEL: Record<ClaimClass, number> = { native: 5, fluent: 4, working: 3 }

// LANG_AFTER_RE: mencari klaim yang ditulis KATA KLAIM dulu, lalu bahasa ("fluent in English and Indonesian").
//
// Bagian pola: `(?<![\p{L}-])` = tidak didahului huruf atau tanda hubung; `(CLAIM_SRC)` = grup 1, kata klaim; `(?![\p{L}])` = tidak diikuti huruf; `((?:\s+[\p{L}'’-]+){0,3}?)` = grup 2, nol sampai tiga kata sela (mis. "in", "berbahasa") yang diambil SESEDIKIT mungkin (`{0,3}?` lazy); `\s+(LANG_LIST)` = grup 3, daftar bahasa. Flag `giu`: global, abaikan huruf besar kecil, Unicode.
// Klaim sesudah kata sifat pada "fluent in ...": "fluent in English and Indonesian", "fasih berbahasa Inggris dan Indonesia".
const LANG_AFTER_RE = new RegExp(`(?<![\\p{L}-])(${CLAIM_SRC})(?![\\p{L}])((?:\\s+[\\p{L}'’-]+){0,3}?)\\s+(${LANG_LIST})`, 'giu')
// Klaim sesudah bahasa: "English fluently", "English and Indonesian are my native languages".
// BEFORE_FILL: kata sela yang boleh berada di antara bahasa dan kata klaim pada bentuk "English fluently" atau "English and Indonesian are my native languages": is, are, was, my, saya, adalah, sangat, very, really, also, both, quite, extremely, sudah, yang, which, that.
const BEFORE_FILL = '(?:\\s+(?:is|are|was|were|am|be|my|our|saya|adalah|sangat|very|really|also|both|quite|extremely|sudah|yang|which|that))*'
// LANG_BEFORE_RE: kebalikan LANG_AFTER_RE: daftar bahasa dulu (grup 1), kata sela BEFORE_FILL, lalu kata klaim (grup 2). Mis. "English and Indonesian are my native languages".
const LANG_BEFORE_RE = new RegExp(`(?<![\\p{L}])(${LANG_LIST})${BEFORE_FILL}\\s+(${CLAIM_SRC})(?![\\p{L}])`, 'giu')
// LANG_ITEM_RE: mencari tiap nama bahasa tunggal di dalam sebuah daftar (dipakai `surfacesOf` untuk memisah "English and Indonesian" menjadi dua nama).
const LANG_ITEM_RE = new RegExp(`(?<![\\p{L}])(${LANG_ALT})(?![\\p{L}])`, 'giu')
// NEGATION_RE: dipakai pada 40 karakter sebelum sebuah klaim. Cocok bila ada kata penyangkal atau aspirasi (not, never, belum, tidak, learning, improving, ingin, belajar, sedang, target, goal, ..., juga bentuk "n't") DAN sesudahnya hanya ada karakter yang bukan akhir kalimat (`[^.!?;]*$` = sampai akhir potongan tanpa titik, tanda seru, tanda tanya, atau titik koma). Artinya penyangkalan masih berlaku pada klaim itu, sehingga "not fluent" atau "learning to be fluent" bukan klaim.
// Kata yang menandakan kalimat bukan klaim ("not fluent", "learning to be fluent", "belum fasih").
const NEGATION_RE = /(?:\b(?:not|never|no|without|yet|belum|tidak|bukan|kurang|learning|improving|improve|developing|aiming|aspire|toward|towards|become|becoming|reach|reaching|ingin|belajar|sedang|target|hope|hoping|goal)\b|n['’]t\b)[^.!?;]*$/i
// NOT_A_SKILL_FILLER: kumpulan kata sela yang menandakan frasa itu bukan klaim kemahiran ("advanced English course", "fluent degree in English"). `Set` dipakai agar pengecekan `has` cepat.
// "fluent degree in English", "advanced English course": bukan klaim kemahiran.
const NOT_A_SKILL_FILLER = new Set(['degree', 'course', 'courses', 'study', 'studies', 'literature', 'class', 'classes', 'certificate', 'certification', 'major', 'minor', 'training', 'test', 'exam', 'score', 'program'])

/**
 * languageKeyOf: mengubah nama bahasa apa pun menjadi kunci baku.
 *
 * Parameter: `name` nama bahasa (bentuk bebas). Nilai kembali: kunci seperti "english", atau nama yang sudah dinormalkan bila tidak dikenal.
 *
 * Langkah kerja: (1) buang tanda kurung dan isinya ("English (TOEFL 600)" menjadi "English"); (2) `norm`; (3) cari di ALIAS_TO_KEY, lalu coba lagi tanpa awalan "bahasa "; (4) tidak ada: pakai teks ternormalisasi itu.
 */
export function languageKeyOf(name: unknown): string {
  // Nama bahasa dibersihkan: buang bagian dalam kurung (mis. "English (TOEFL 600)") lalu normalkan huruf.
  const bare = norm(String(name ?? '').replace(/\(.*$/, ''))
  // Cari kunci baku di kamus alias; bila tidak ada, coba tanpa awalan "bahasa "; bila tetap tak ada, pakai nama bersih itu sendiri.
  return ALIAS_TO_KEY.get(bare) ?? ALIAS_TO_KEY.get(bare.replace(/^bahasa /, '')) ?? bare
}

/**
 * languageFactsFromRows: mengubah baris tabel `user_skills` menjadi daftar LanguageFact.
 *
 * Parameter: `rows` baris dari database (bentuk bebas). Nilai kembali: daftar bahasa, satu per kunci; baris yang bukan bahasa dibuang.
 *
 * Langkah kerja: (1) lewati baris tanpa nama; (2) hitung kunci baku; (3) baris dianggap bahasa bila kategorinya memuat "lang" atau "bahasa", ATAU namanya dikenal di kamus alias; (4) tingkat dari `proficiency_level` dibulatkan dan dijepit ke 1..5, kosong atau tidak sah = 3; (5) bila kunci sama muncul dua kali, simpan yang tingkatnya lebih tinggi.
 *
 * Kalau diubah: tingkat bawaan 3 berarti bahasa tanpa tingkat dianggap menengah; mengubahnya ke 5 membuat klaim "fluent" lolos untuk bahasa yang belum dinilai pengguna.
 */
/** Bahasa dari baris `user_skills` (kategori `language`, atau nama bahasa yang dikenal). Tingkat kosong dianggap 3. */
export function languageFactsFromRows(rows: unknown): LanguageFact[] {
  // Bukan larik: tidak ada fakta bahasa, kembalikan larik kosong.
  if (!Array.isArray(rows)) return []
  // Peta bahasa per kunci baku (satu bahasa satu entri).
  const byKey = new Map<string, LanguageFact>()
  // Telusuri tiap baris `user_skills`.
  for (const raw of rows) {
    // Lewati elemen yang bukan objek.
    if (!raw || typeof raw !== 'object') continue
    // Perlakukan elemen sebagai kamus kunci-string (`as` untuk TypeScript).
    const r = raw as Record<string, unknown>
    // Nama bahasa dari kolom `name`.
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    // Nama kosong: lewati.
    if (!name) continue
    // Kunci baku bahasa.
    const key = languageKeyOf(name)
    // `known` = nama bahasa ini ada di kamus alias. Baris `user_skills` bisa berisi skill lain (React, SQL), jadi yang diambil hanya yang kategorinya bahasa atau namanya dikenal.
    const known = ALIAS_TO_KEY.has(key)
    // Kategori baris (string, atau kosong).
    const category = typeof r.category === 'string' ? r.category : ''
    // Lewati baris yang kategorinya bukan bahasa dan namanya bukan bahasa yang dikenal.
    if (!/lang|bahasa/i.test(category) && !known) continue
    // Tingkat kemahiran mentah dari `proficiency_level`.
    const n = Number(r.proficiency_level)
    // Tingkat: bila `proficiency_level` angka sah >= 1, dibulatkan dan dibatasi paling tinggi 5; selain itu 3 (menengah).
    const level = Number.isFinite(n) && n >= 1 ? Math.min(5, Math.round(n)) : 3
    // Entri yang sudah ada untuk bahasa ini.
    const prev = byKey.get(key)
    // Dedup per kunci: simpan entri baru bila belum ada, atau bila tingkatnya lebih tinggi dari yang tersimpan.
    if (!prev || level > prev.level) byKey.set(key, { name, key, level })
  }
  // Kembalikan semua entri (nilai peta) sebagai larik.
  return [...byKey.values()]
}

/**
 * LEVEL_LABEL_EN: label tingkat untuk prompt (Inggris): 5 native or fluent, 4 fluent/professional proficiency, 3 working proficiency (intermediate), 2 basic, 1 basic (beginner). `Record<number, string>` = kamus kunci angka bernilai string.
 */
const LEVEL_LABEL_EN: Record<number, string> = {
  5: 'native or fluent', // 5: native atau fluent
  4: 'fluent, professional proficiency', // 4: fluent, profesional
  3: 'working proficiency (intermediate)', // 3: kemahiran kerja menengah
  2: 'basic', // 2: dasar
  1: 'basic (beginner)', // 1: dasar (pemula)
}

/**
 * languagePromptLines: membuat baris prompt yang mendaftar bahasa pengguna beserta tingkatnya, supaya model tahu batasnya.
 *
 * Parameter: `langs` daftar LanguageFact (boleh null atau undefined). Nilai kembali: larik baris teks; kosong bila tidak ada bahasa.
 *
 * Format: satu baris skala ("Languages and proficiency (scale 1-5: ...)") lalu "- Nama: tingkat (label)" per bahasa. Operator `?? 'working proficiency (intermediate)'` memberi label cadangan untuk tingkat di luar tabel.
 */
/** Baris prompt: daftar bahasa dengan tingkatnya. Kosong bila profil tidak punya bahasa. */
export function languagePromptLines(langs: LanguageFact[] | null | undefined): string[] {
  // Tidak ada bahasa: tidak ada baris prompt.
  if (!langs || langs.length === 0) return []
  // Susun baris prompt:
  return [
    // Baris judul: skala 1 sampai 5 beserta artinya.
    'Languages and proficiency (scale 1-5: 5 = native or fluent, 4 = fluent or professional, 3 = working or intermediate, 1-2 = basic):',
    // Satu baris per bahasa: nama, tingkat, dan labelnya (label bawaan bila tingkat tak dikenal).
    ...langs.map((l) => `- ${l.name}: ${l.level} (${LEVEL_LABEL_EN[l.level] ?? 'working proficiency (intermediate)'})`),
  ]
}

/**
 * LangMatch: satu kecocokan klaim bahasa di teks.
 *
 *   - start, end: posisi di teks.
 *   - claim: kata klaim ("fluent").
 *   - cls: golongan klaim (native, fluent, working).
 *   - surfaces: nama bahasa seperti tertulis di teks.
 *   - form: 'after' (kata klaim lebih dulu) atau 'before' (bahasa lebih dulu).
 *   - filler: kata sela (untuk bentuk 'after').
 */
interface LangMatch {
  // Posisi awal klaim di kalimat.
  start: number
  // Posisi akhir klaim.
  end: number
  // Kata klaim (mis. "fluent").
  claim: string
  // Kelas klaim: native, fluent, atau working.
  cls: ClaimClass
  /** Nama bahasa seperti tertulis di teks. */
  surfaces: string[]
  // Bentuk klaim: `after` (klaim di depan bahasa, "fluent in English") atau `before` ("English fluently").
  form: 'after' | 'before'
  // Kata sela di antara klaim dan daftar bahasa.
  filler: string
}

/**
 * langMatches: mencari semua klaim kemahiran bahasa di sebuah teks.
 *
 * Parameter: `text` teks (biasanya satu kalimat). Nilai kembali: daftar LangMatch urut menurut posisi.
 *
 * Langkah kerja: (1) cari bentuk 'after' (LANG_AFTER_RE); lewati bila 40 karakter sebelumnya memuat penyangkalan (NEGATION_RE) atau kata sela termasuk NOT_A_SKILL_FILLER; (2) cari bentuk 'before' (LANG_BEFORE_RE); lewati bila tumpang tindih dengan kecocokan 'after' atau didahului penyangkalan; (3) urutkan menurut posisi.
 */
function langMatches(text: string): LangMatch[] {
  // Daftar kecocokan hasil.
  const out: LangMatch[] = []
  // `surfacesOf(list)`: memecah satu teks daftar bahasa menjadi nama-namanya: `matchAll` mengembalikan semua kecocokan, spread `[...]` mengubahnya jadi larik, `m[1]` = nama yang ditangkap.
  const surfacesOf = (list: string): string[] => [...list.matchAll(LANG_ITEM_RE)].map((m) => m[1])
  // Cari klaim bentuk "klaim ... bahasa" di kalimat.
  for (const m of text.matchAll(LANG_AFTER_RE)) {
    // Posisi awal kecocokan.
    const start = m.index ?? 0
    // Ambil 40 karakter sebelum klaim (`Math.max(0, ...)` mencegah indeks negatif di awal teks). Bila ada penyangkalan atau aspirasi di sana, klaim itu bukan klaim: lewati.
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    // Kata sela (grup 2), dipangkas.
    const filler = (m[2] ?? '').trim()
    // Kata sela dipecah per spasi; bila salah satunya termasuk NOT_A_SKILL_FILLER ("course", "degree", ...), frasa itu bukan klaim kemahiran.
    if (filler.split(/\s+/).some((w) => NOT_A_SKILL_FILLER.has(w.toLowerCase()))) continue
    // Simpan kecocokan: posisi, klaim (grup 1), kelasnya, nama-nama bahasa (grup 3), bentuk `after`, dan kata sela.
    out.push({ start, end: start + m[0].length, claim: m[1], cls: claimClass(m[1]), surfaces: surfacesOf(m[3]), form: 'after', filler })
  }
  // Cari klaim bentuk "bahasa ... klaim" (kebalikan).
  for (const m of text.matchAll(LANG_BEFORE_RE)) {
    // Posisi awal.
    const start = m.index ?? 0
    // Posisi akhir.
    const end = start + m[0].length
    // Bentuk 'before' dilewati bila rentangnya tumpang tindih dengan kecocokan 'after' yang sudah dicatat (agar satu klaim tidak dihitung dua kali).
    if (out.some((o) => start < o.end && end > o.start)) continue
    // Lewati bila ada kata penyangkal (not, belum, learning, dan sejenisnya) dalam 40 karakter sebelumnya.
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    // Simpan kecocokan bentuk `before` (klaim di grup 2, bahasa di grup 1).
    out.push({ start, end, claim: m[2], cls: claimClass(m[2]), surfaces: surfacesOf(m[1]), form: 'before', filler: '' })
  }
  // Kembalikan kecocokan terurut menurut posisi awal.
  return out.sort((a, b) => a.start - b.start)
}

/**
 * levelOf: tingkat bahasa pengguna untuk nama bahasa tertulis (`surface`), atau `null` bila bahasa itu tidak ada di profil.
 */
function levelOf(langs: LanguageFact[], surface: string): number | null {
  // Kunci baku bahasa yang diklaim.
  const key = languageKeyOf(surface)
  // Cari bahasa itu di daftar bahasa profil.
  const f = langs.find((l) => l.key === key)
  // Tingkat dari profil, atau null bila bahasa tidak ada di profil.
  return f ? f.level : null
}

/**
 * languageViolations: pelanggaran kemahiran bahasa pada satu kalimat.
 *
 * Parameter: `sentence` satu kalimat; `langs` bahasa pengguna. Nilai kembali: daftar ClaimGuardViolation (kosong bila aman).
 *
 * Langkah kerja: untuk tiap klaim dan tiap bahasa di dalamnya, bandingkan tingkat profil dengan tingkat yang dituntut golongan klaim (REQUIRED_LEVEL). Klaim 'working' untuk bahasa yang tidak terdaftar DIABAIKAN (kalimat netral seperti "comfortable working in English"). Bahasa tidak terdaftar pada klaim lain = pelanggaran "tidak punya dasar"; terdaftar tetapi tingkat kurang = pelanggaran "melebihi profil".
 */
function languageViolations(sentence: string, langs: LanguageFact[]): ClaimGuardViolation[] {
  // Daftar pelanggaran.
  const out: ClaimGuardViolation[] = []
  // Telusuri tiap klaim bahasa di kalimat.
  for (const m of langMatches(sentence)) {
    // Satu klaim bisa menyebut beberapa bahasa; periksa satu per satu.
    for (const surface of m.surfaces) {
      // Kunci baku bahasa.
      const key = languageKeyOf(surface)
      // Tingkat bahasa itu di profil (null bila tak ada).
      const level = levelOf(langs, surface)
      // Tingkat minimal yang membenarkan klaim ini (native 5, fluent 4, working 3).
      const need = REQUIRED_LEVEL[m.cls]
      // Klaim "working" untuk bahasa yang tidak terdaftar tidak ditandai (kalimat netral seperti "comfortable working in English").
      if (level === null && m.cls === 'working') continue
      // Tidak melanggar bila tingkat di profil sudah mencukupi.
      if (level !== null && level >= need) continue
      // Catat pelanggaran:
      out.push({
        // jenis `language_level`,
        kind: 'language_level',
        // kalimat lengkap,
        sentence,
        // potongan klaim di kalimat,
        claim: sentence.slice(m.start, m.end).trim(),
        // kode pendek (bahasa dan kelas klaim),
        code: `language:${key}:${m.cls}`,
        // pesan untuk pengguna:
        message:
          // bila bahasa tidak ada di profil,
          level === null
            // pesan: kemahiran ini tidak punya dasar karena bahasanya tidak ada di daftar bahasa profil;
            ? `Kemahiran bahasa "${m.claim} ${surface}" tidak punya dasar: ${surface} tidak ada di daftar bahasa profilmu.`
            // bila ada tetapi tingkatnya kurang, pesan: klaim melebihi tingkat di profil (dari 5).
            : `Kemahiran bahasa "${m.claim}" untuk ${surface} melebihi profilmu (tingkat ${level} dari 5).`,
      })
    }
  }
  // Kembalikan semua pelanggaran bahasa.
  return out
}

/**
 * COPULA_BEFORE: regex untuk teks tepat sebelum klaim yang menandakan klaim tentang diri sendiri atau awal kalimat: "I am", "we are", "I'm", "saya adalah", dengan kata penguat opsional (also, very, sangat, juga, cukup), ATAU awal teks/kalimat (`(?:^|[.!?]\s+|\n\s*)`). `$` di ujung berarti "tepat di akhir potongan teks". Hanya bentuk ini yang aman ditulis ulang.
 */
const COPULA_BEFORE = /(?:(?:\b(?:am|are|is|be|being|was|were|saya|adalah)|['’](?:m|re))\s+(?:(?:also|both|quite|very|highly|extremely|really|sangat|juga|cukup)\s+)*|(?:^|[.!?]\s+|\n\s*))$/i
/**
 * REWRITE_FILLER: kata sela yang masih boleh ada antara kata klaim dan nama bahasa pada bentuk yang aman ditulis ulang (kosong, in, of, at, with, dalam, berbahasa, bahasa, secara).
 */
const REWRITE_FILLER = new Set(['', 'in', 'of', 'at', 'with', 'dalam', 'berbahasa', 'bahasa', 'secara'])
/**
 * NOUN_AFTER: bila 20 karakter sesudah klaim berupa kata benda seperti speaker, language, communicator, writer, skills, penutur, kemampuan, kalimat itu bukan bentuk sederhana "fluent in X", jadi tidak ditulis ulang.
 */
const NOUN_AFTER = /^\s*(?:speaker|speakers|speaking|language|languages|communicator|communication|writer|writing|skills?|penutur|kemampuan)\b/i

/**
 * rewritePhrase: frasa pengganti sesuai tingkat bahasa pengguna. Tingkat >= 4 "fluent in" (Indonesia: "fasih berbahasa"); tingkat 3 "comfortable working in" ("nyaman bekerja dalam bahasa"); di bawahnya "familiar with basic" ("memahami dasar bahasa").
 */
function rewritePhrase(level: number, idText: boolean): string {
  // Teks Indonesia: tingkat 4 ke atas "fasih berbahasa", tingkat 3 "nyaman bekerja dalam bahasa", selain itu "memahami dasar bahasa".
  if (idText) return level >= 4 ? 'fasih berbahasa' : level === 3 ? 'nyaman bekerja dalam bahasa' : 'memahami dasar bahasa'
  // Teks Inggris: tingkat 4 ke atas "fluent in", tingkat 3 "comfortable working in", selain itu "familiar with basic".
  return level >= 4 ? 'fluent in' : level === 3 ? 'comfortable working in' : 'familiar with basic'
}

/**
 * joinList: menyambung nama bahasa menjadi kalimat: satu nama apa adanya; beberapa nama dipisah koma dengan "and" (atau "dan") sebelum yang terakhir. Template string dengan `slice(0, -1)` = semua kecuali terakhir.
 */
const joinList = (items: string[], idText: boolean): string =>
  // Satu item: apa adanya; bila lebih, gabung dengan koma dan sambung "dan" (Indonesia) atau "and" (Inggris) sebelum item terakhir.
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${idText ? 'dan' : 'and'} ${items[items.length - 1]}`

/**
 * rewriteLanguageOverclaims: menulis ulang klaim kemahiran yang melebihi profil, hanya untuk bentuk sederhana "<kopula> fluent in X and Y".
 *
 * Contoh: "I am fluent in English and Indonesian" (English tingkat 3) menjadi "I am fluent in Indonesian and comfortable working in English". Bentuk lain atau bahasa yang tidak terdaftar dibiarkan; pemanggil menolaknya lewat `findClaimGuardViolations`.
 *
 * Parameter: `text` teks; `langs` bahasa pengguna (null atau kosong = tidak diubah). Nilai kembali: `{ text, changed }`.
 *
 * Langkah kerja: untuk tiap klaim bentuk 'after' dari BELAKANG ke depan (supaya posisi klaim yang belum diproses tidak bergeser oleh penggantian): lewati bila ada bahasa tak terdaftar, bila semua bahasa sudah memenuhi tingkatnya, bila kata sela di luar REWRITE_FILLER, bila bukan didahului kopula, atau bila diikuti kata benda. Selebihnya, kelompokkan bahasa per frasa pengganti (yang tertinggi dulu), susun klausa, kapitalkan huruf pertama bila di awal kalimat, dan tempelkan menggantikan klaim lama.
 *
 * Efek samping: tidak ada (teks baru dikembalikan; masukan tidak diubah).
 *
 * Kalau diubah: bila syarat kopula dihapus, klaim di bagian kalimat lain (mis. "the fluent English speakers") ikut ditulis ulang dan kalimat menjadi janggal.
 */
/**
 * Tulis ulang klaim kemahiran yang melebihi profil, hanya untuk bentuk sederhana "<kopula> fluent in X and Y" ("I am fluent
 * in English and Indonesian" menjadi "I am fluent in Indonesian and comfortable working in English"). Bentuk lain, atau bahasa
 * yang tidak terdaftar, dibiarkan: pemanggil menolaknya lewat `findClaimGuardViolations`.
 */
export function rewriteLanguageOverclaims(text: string, langs: LanguageFact[] | null | undefined): { text: string; changed: boolean } {
  // Tidak ada daftar bahasa atau teks kosong: kembalikan teks apa adanya, tidak berubah.
  if (!langs || !text) return { text, changed: false }
  // Teks hasil, awalnya sama dengan masukan.
  let out = text
  // Penanda apakah ada perubahan.
  let changed = false
  // Hanya bentuk 'after' yang ditulis ulang, diproses dari akhir teks ke awal (`reverse`) supaya posisi `start` dan `end` kecocokan lain tetap benar sesudah teks diganti.
  const matches = langMatches(text).filter((m) => m.form === 'after').reverse()
  // Telusuri kecocokan dari belakang ke depan (posisi awal tidak bergeser oleh penggantian).
  for (const m of matches) {
    // Tingkat tiap bahasa yang disebut di profil.
    const levels = m.surfaces.map((s) => levelOf(langs, s))
    // Bila ada bahasa yang tidak terdaftar di profil, jangan ditulis ulang (tidak ada tingkat yang bisa dipakai); biarkan dilaporkan sebagai pelanggaran.
    if (levels.some((l) => l === null)) continue
    // Hanya tulis ulang bila SALAH SATU bahasa tingkatnya di bawah yang dituntut klaim. Jika semuanya memenuhi, klaim itu benar dan dibiarkan. `(l as number)` = type assertion bahwa `l` bukan null pada titik ini.
    if (!levels.some((l) => (l as number) < REQUIRED_LEVEL[m.cls])) continue
    // Kata sela harus yang sederhana ("in", "dalam", dan sebagainya). Kata sela lain berarti bentuk kalimatnya rumit dan tidak dikutak-katik.
    if (!REWRITE_FILLER.has(m.filler.toLowerCase())) continue
    // Klaim harus didahului kopula ("I am ...") atau awal kalimat: 30 karakter sebelum klaim diuji dengan COPULA_BEFORE.
    if (!COPULA_BEFORE.test(text.slice(Math.max(0, m.start - 30), m.start))) continue
    // Jika setelah daftar bahasa langsung ada kata benda (speaker, skills), jangan ditulis ulang.
    if (NOUN_AFTER.test(text.slice(m.end, m.end + 20))) continue
    // Apakah klaim berbahasa Indonesia (menentukan bahasa kalimat pengganti).
    const idText = ID_CLAIM_RE.test(m.claim)
    // Kelompok per frasa, yang tingkatnya paling tinggi lebih dulu.
    const groups = new Map<string, { names: string[]; top: number }>()
    // Mengelompokkan bahasa menurut frasa pengganti: bahasa dengan frasa sama digabung ("fluent in Indonesian and Japanese"). `groups` Map frasa ke { names, top } (top = tingkat tertinggi dalam kelompok, dipakai mengurutkan).
    m.surfaces.forEach((surface, i) => {
      // Tingkat bahasa ke-i.
      const level = levels[i] as number
      // Frasa pengganti yang sesuai tingkat.
      const phrase = rewritePhrase(level, idText)
      // Nama bahasa; untuk teks Indonesia awalan "bahasa" dibuang.
      const name = idText ? surface.replace(/^bahasa\s+/i, '') : surface
      // Ambil kelompok untuk frasa itu (atau kelompok kosong baru).
      const g = groups.get(phrase) ?? { names: [], top: 0 }
      // Simpan kelompok dengan nama bahasa ditambahkan dan tingkat tertinggi dicatat.
      groups.set(phrase, { names: [...g.names, name], top: Math.max(g.top, level) })
    })
    // Menyusun klausa pengganti: kelompok diurutkan dari tingkat tertinggi (`sort` dengan `b[1].top - a[1].top`), tiap kelompok menjadi "<frasa> <nama-nama>", lalu disambung `joinList`.
    let clause = joinList(
      // Urutkan kelompok dari tingkat tertinggi lalu bentuk "frasa daftar-bahasa" tiap kelompok.
      [...groups].sort((a, b) => b[1].top - a[1].top).map(([phrase, g]) => `${phrase} ${joinList(g.names, idText)}`),
      // Penyambung "dan" atau "and" sesuai bahasa teks.
      idText
    )
    // Awal kalimat: huruf pertama kapital.
    if (/(?:^|[.!?]\s+|\n\s*)$/.test(text.slice(Math.max(0, m.start - 6), m.start)) || m.start === 0) clause = clause.charAt(0).toUpperCase() + clause.slice(1)
    // Penggantian: bagian sebelum klaim + klausa baru + bagian sesudah klaim.
    out = `${out.slice(0, m.start)}${clause}${out.slice(m.end)}`
    // Tandai ada perubahan.
    changed = true
  }
  // Kembalikan teks dan penanda perubahan.
  return { text: out, changed }
}

// ───────────────────────────────────────────────────────────── 2. tahun penghargaan dan publikasi

/**
 * YEAR_RE: pola tahun: `\b(?:19|20)\d{2}\b` = empat digit berawalan 19 atau 20 dengan batas kata di kedua sisi (jadi 1999 atau 2026; "12026" tidak cocok). Flag `g` = semua kemunculan.
 */
const YEAR_RE = /\b(?:19|20)\d{2}\b/g

/**
 * canonicalAchievementYear: menentukan tahun yang dipakai untuk satu penghargaan atau publikasi.
 *
 * Parameter: `row` baris dengan kolom opsional title, issuer, description, achievement_date. Nilai kembali: tahun (4 digit) atau string kosong.
 *
 * Urutan prioritas: (1) tepat SATU tahun unik di judul ("Hackathon 2026"); (2) tahun di deskripsi tepat di samping nama penyelenggara ("ICIC-APTIKOM 2026 (8 to 9 Oct 2026)"); (3) tahun dari `achievement_date`. Alasan: tanggal isian 1 Januari sering hanya tebakan tahun, sedangkan deskripsi memuat tahun acara sebenarnya (BL-025).
 *
 * Kalau diubah: bila urutan dibalik (tanggal lebih dulu), surat kembali menulis tahun salah seperti kasus "ICIC-APTIKOM, 2025" padahal makalahnya 2026.
 */
/**
 * Tahun yang dipakai untuk satu penghargaan atau publikasi. Urutan: satu tahun di judul ("Hackathon 2026"), tahun di
 * deskripsi tepat di samping nama penyelenggara ("ICIC-APTIKOM 2026 (8 to 9 Oct 2026)"), lalu tahun `achievement_date`.
 * Tanggal isian 1 Januari sering hanya tahun tebakan, sedangkan deskripsi memuat tahun acara yang sebenarnya (BL-025).
 */
export function canonicalAchievementYear(row: { title?: unknown; issuer?: unknown; description?: unknown; achievement_date?: unknown }): string {
  // Tahun dari awal `achievement_date` (regex `^(\d{4})` = empat digit pertama). `?.[1] ?? ''`: ambil grup 1 bila ada kecocokan, jika tidak string kosong.
  const dateYear = /^(\d{4})/.exec(typeof row.achievement_date === 'string' ? row.achievement_date : '')?.[1] ?? ''
  // Kumpulkan semua tahun di judul tanpa duplikat: `match(YEAR_RE) ?? []` (larik kosong bila tak ada), `new Set` membuang yang sama, spread mengubahnya jadi larik.
  const titleYears = [...new Set(String(row.title ?? '').match(YEAR_RE) ?? [])]
  // Bila judul hanya memuat satu tahun, itulah tahun resminya (tahun di judul menang atas kolom tanggal).
  if (titleYears.length === 1) return titleYears[0]
  // Nama penyelenggara (issuer), dipangkas.
  const issuer = typeof row.issuer === 'string' ? row.issuer.trim() : ''
  // Deskripsi, bila string.
  const description = typeof row.description === 'string' ? row.description : ''
  // Bila penyelenggara minimal 3 karakter dan deskripsi ada:
  if (issuer.length >= 3 && description) {
    // Pola dibangun dari nama penyelenggara (di-escape): penyelenggara, spasi opsional, SATU pemisah dari kelas `[\s,(:-]` (spasi, koma, kurung buka, titik dua, atau strip), spasi opsional, lalu tahun (grup 1). Flag `i` = abaikan huruf besar kecil. Contoh: "ICIC-APTIKOM 2026" atau "ICIC-APTIKOM (2026".
    const m = new RegExp(`${esc(issuer)}\\s*[\\s,(:-]\\s*((?:19|20)\\d{2})\\b`, 'i').exec(description)
    // Bila ketemu, tahun itu (grup 1) yang dipakai.
    if (m) return m[1]
  }
  // Terakhir: tahun dari kolom tanggal (kosong bila tidak ada).
  return dateYear
}

/**
 * withCanonicalAchievementYears: salinan daftar baris penghargaan dengan `achievement_date` yang tahunnya sudah dikoreksi, untuk `buildAchievementLines` di profile-context.ts (yang mengambil tahun dari awal tanggal).
 *
 * Generik `<T>`: tipe masukan dipertahankan di keluaran. Bila masukan bukan larik dikembalikan apa adanya. Baris berbentuk teks, baris tanpa tahun sah, dan baris yang tahunnya sudah benar dikembalikan tanpa diubah. Selain itu dibuat objek baru dengan tahun diganti dan sisa tanggal ("-MM-DD") dipertahankan, atau "-01-01" bila tanggal hanya tahun.
 *
 * Efek samping: tidak ada (objek baru dibuat; `rows` asli tidak diubah). `as unknown as T` di akhir adalah "pelarian" tipe: meyakinkan TypeScript bahwa hasil `map` bertipe T.
 */
/**
 * Salinan baris penghargaan dengan `achievement_date` yang tahunnya sudah dikoreksi, untuk `buildAchievementLines`
 * (profile-context.ts mengambil tahun dari awal tanggal). Baris berbentuk teks dan baris yang tahunnya sudah benar
 * dikembalikan apa adanya.
 */
export function withCanonicalAchievementYears<T>(rows: T): T {
  // Bukan larik: kembalikan apa adanya.
  if (!Array.isArray(rows)) return rows
  // Peta (map) tiap elemen menjadi elemen baru; `return raw` di dalam callback berarti "elemen ini tidak diubah".
  return rows.map((raw) => {
    // Elemen bukan objek: kembalikan apa adanya.
    if (!raw || typeof raw !== 'object') return raw
    // Perlakukan elemen sebagai kamus kunci-string.
    const r = raw as Record<string, unknown>
    // Tahun resmi penghargaan ini.
    const year = canonicalAchievementYear(r)
    // Tanggal di kolom (string atau kosong).
    const date = typeof r.achievement_date === 'string' ? r.achievement_date : ''
    // Tidak diubah bila tahun resmi kosong, atau tanggal yang ada sudah dimulai dengan tahun itu.
    if (!year || date.startsWith(year)) return raw
    // Objek baru: spread `...r` menyalin semua kolom lama, lalu `achievement_date` ditimpa dengan tahun resmi + sisa tanggal lama (dari indeks 4), atau "-01-01" bila tanggal lama hanya tahun.
    return { ...r, achievement_date: `${year}${date.length > 4 ? date.slice(4) : '-01-01'}` }
  // Tutup `map`; hasilnya dipaksa ke tipe masukan (`as unknown as T`) karena fungsi ini generik.
  }) as unknown as T
}

/**
 * achievementYearFacts: membuat daftar fakta tahun per penghargaan dari baris tabel `achievements`, untuk `findClaimGuardViolations`.
 *
 * Setiap penghargaan diberi satu atau dua "kunci" untuk dikenali di teks: nama penyelenggara (ternormalisasi, minimal 4 huruf, supaya penyelenggara pendek tidak salah cocok) dan judul tanpa tahun (minimal 2 kata dan 10 huruf). Penghargaan tanpa tahun atau tanpa kunci dibuang.
 */
/** Fakta tahun per penghargaan, untuk `findClaimGuardViolations`. Penyelenggara yang pendek (kurang dari 4 huruf) tidak jadi kunci. */
export function achievementYearFacts(rows: unknown): AchievementYearFact[] {
  // Bukan larik: kosong.
  if (!Array.isArray(rows)) return []
  // Wadah fakta.
  const out: AchievementYearFact[] = []
  // Telusuri tiap baris penghargaan.
  for (const raw of rows) {
    // Lewati elemen bukan objek.
    if (!raw || typeof raw !== 'object') continue
    // Perlakukan elemen sebagai kamus kunci-string.
    const r = raw as Record<string, unknown>
    // Judul, dipangkas.
    const title = typeof r.title === 'string' ? r.title.trim() : ''
    // Tanpa judul: lewati.
    if (!title) continue
    // Tahun resmi.
    const year = canonicalAchievementYear(r)
    // Tanpa tahun: lewati.
    if (!year) continue
    // `keys` adalah Set agar kunci kembar (penyelenggara dan judul sama) tidak tercatat dua kali.
    const keys = new Set<string>()
    // Penyelenggara dinormalkan.
    const issuer = norm(String(r.issuer ?? ''))
    // Penyelenggara minimal 4 karakter dijadikan kunci pencocokan.
    if (issuer.length >= 4) keys.add(issuer)
    // Judul tanpa tahun: semua tahun diganti spasi lalu dinormalkan. Dipakai sebagai kunci bila cukup panjang dan spesifik.
    const bareTitle = norm(title.replace(YEAR_RE, ' '))
    // Judul tanpa tahun dijadikan kunci bila minimal dua kata dan 10 karakter.
    if (bareTitle.split(' ').length >= 2 && bareTitle.length >= 10) keys.add(bareTitle)
    // Simpan fakta (judul, tahun, kunci) bila ada kunci.
    if (keys.size > 0) out.push({ title, year, keys: [...keys] })
  }
  // Kembalikan semua fakta.
  return out
}

/**
 * KeyHit: satu kemunculan sebuah kunci penghargaan di dalam kalimat (posisi `start` dan `end` pada teks yang diratakan).
 */
interface KeyHit { fact: AchievementYearFact; start: number; end: number }

/**
 * achievementViolations: memeriksa tahun penghargaan pada satu kalimat.
 *
 * Parameter: `sentence` satu kalimat; `facts` fakta tahun per penghargaan. Nilai kembali: daftar pelanggaran 'achievement_year'.
 *
 * Langkah kerja: (1) ratakan kalimat (tanda baca menjadi spasi) dan cari semua kemunculan kunci penghargaan; (2) buang kemunculan yang berada di dalam kemunculan lain yang lebih panjang ("aptikom" di dalam "icic aptikom"); (3) untuk tiap tahun di kalimat, cari kunci yang terdekat: kunci SEBELUM tahun paling jauh 30 karakter, atau kunci SESUDAH tahun paling jauh 12 karakter (diberi penalti agar kalah dari yang sebelum); kunci lain yang terselip di antara kunci itu dan tahun mengambil alih tahunnya; (4) bila tahun itu bukan tahun resmi penghargaan terdekat, catat pelanggaran (satu kali per kode).
 *
 * Kalau diubah: batas 30 dan 12 karakter menentukan seberapa jauh sebuah tahun dianggap "milik" sebuah penghargaan; terlalu lebar menuduh tahun lain yang tidak terkait.
 */
function achievementViolations(sentence: string, facts: AchievementYearFact[]): ClaimGuardViolation[] {
  // Teks dinormalkan dengan posisi: tanda baca menjadi spasi, jadi "ICIC-APTIKOM" dan "icic aptikom" sama.
  const flat = ` ${sentence.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ')} `
  // Daftar kemunculan kunci penghargaan di kalimat.
  const hits: KeyHit[] = []
  // Untuk tiap fakta penghargaan...
  for (const fact of facts) {
    // ...dan tiap kuncinya:
    for (const key of fact.keys) {
      // Pola untuk satu kunci: tidak didahului huruf atau angka, kuncinya (spasi menjadi `\s+`), tidak diikuti huruf atau angka. Flag `gu`: semua kemunculan, Unicode.
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(key).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'gu')
      // Catat tiap kemunculan kunci di kalimat (fakta, posisi awal, posisi akhir).
      for (const m of flat.matchAll(re)) hits.push({ fact, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
    }
  }
  // Tidak ada kemunculan: tidak ada pelanggaran.
  if (hits.length === 0) return []
  // Kunci yang ada di dalam kunci lain pada posisi yang sama kalah ("aptikom" di dalam "icic aptikom").
  // `specific`: hanya kemunculan yang BUKAN bagian dari kemunculan lain yang lebih panjang (rentangnya berisi dan lebih panjang). Tujuannya agar "aptikom" tidak dihitung bila "icic aptikom" sudah cocok di posisi yang sama.
  const specific = hits.filter((h) => !hits.some((o) => o !== h && o.start <= h.start && o.end >= h.end && (o.end - o.start) > (h.end - h.start)))
  // Daftar pelanggaran.
  const out: ClaimGuardViolation[] = []
  // Kode pelanggaran yang sudah dicatat (agar tidak ganda).
  const seen = new Set<string>()
  // Loop atas setiap tahun di kalimat (`ym` = kecocokan tahun; `ys` dan `ye` = posisi awal dan akhirnya).
  for (const ym of flat.matchAll(YEAR_RE)) {
    // Posisi awal tahun di kalimat.
    const ys = ym.index ?? 0
    // Posisi akhir tahun.
    const ye = ys + ym[0].length
    // `near`: jarak sebuah kunci ke tahun ini, atau null bila terlalu jauh. Kunci di kiri tahun (maks 30 karakter) = jarak sebenarnya. Kunci di kanan tahun (maks 12 karakter) = jarak ditambah 1000 sehingga selalu kalah dari kunci di kiri.
    const near = (h: KeyHit): number | null => {
      // Kunci di kiri tahun dengan jarak maksimal 30 karakter: jaraknya.
      if (h.end <= ys && ys - h.end <= 30) return ys - h.end
      // Kunci di kanan tahun dengan jarak maksimal 12 karakter: jaraknya + 1000 (kurang diutamakan dibanding yang di kiri).
      if (h.start >= ye && h.start - ye <= 12) return h.start - ye + 1000
      // Selain itu kunci tidak berhubungan dengan tahun ini: null.
      return null
    }
    // Daftar kandidat kunci untuk tahun ini: (1) beri jarak, (2) buang yang null (type predicate `c is { h: KeyHit; d: number }` memberi tahu TypeScript bahwa `d` bukan null), (3) buang kunci yang terhalang kunci lain di antaranya dan tahun, (4) urutkan dari yang terdekat.
    const candidates = specific
      // Hitung jarak tiap kunci ke tahun ini.
      .map((h) => ({ h, d: near(h) }))
      // Buang kunci yang tidak berhubungan (jarak null).
      .filter((c): c is { h: KeyHit; d: number } => c.d !== null)
      // Tahun milik kunci terdekat; kunci lain di antara kunci itu dan tahun mengambil tahunnya.
      .filter((c) => !specific.some((o) => o !== c.h && o.start >= c.h.end && o.end <= ys))
      // Urutkan dari yang terdekat.
      .sort((a, b) => a.d - b.d)
    // Tidak ada kunci dekat: lewati tahun ini.
    if (candidates.length === 0) continue
    // `best` = jarak terdekat; `group` = semua kunci dengan jarak itu (bisa lebih dari satu bila beberapa penghargaan berbagi teks yang sama).
    const best = candidates[0].d
    // Semua kunci dengan jarak terdekat itu.
    const group = candidates.filter((c) => c.d === best).map((c) => c.h)
    // Bila tahun di teks sama dengan tahun resmi salah satu penghargaan dalam kelompok terdekat, tidak ada pelanggaran.
    if (group.some((h) => h.fact.year === ym[0])) continue
    // Fakta penghargaan milik kunci terdekat.
    const fact = group[0].fact
    // Kode pelanggaran: tahun, kunci pertama fakta, dan tahun yang tertulis.
    const code = `achievement_year:${fact.keys[0]}:${ym[0]}`
    // `seen` mencegah pelanggaran dengan kode sama dilaporkan dua kali dalam satu kalimat.
    if (seen.has(code)) continue
    // Catat kode ini sudah dilaporkan.
    seen.add(code)
    // Catat pelanggaran:
    out.push({
      // jenis `achievement_year`,
      kind: 'achievement_year',
      // kalimat lengkap,
      sentence,
      // klaim: judul penghargaan + tahun yang tertulis,
      claim: `${fact.title} ${ym[0]}`,
      // kode pendek,
      code,
      // pesan untuk pengguna: tahun yang tertulis tidak sesuai dengan profil (sebut tahun resminya).
      message: `Tahun "${ym[0]}" untuk "${fact.title}" tidak sesuai profilmu (${fact.year}).`,
    })
  }
  // Kembalikan semua pelanggaran tahun penghargaan.
  return out
}

// ───────────────────────────────────────────────────────────── 3. IPK dan pernyataan "tidak ada di profil"

/**
 * gpaFactsFromRows: mengambil IPK dari baris tabel `education`.
 *
 * Hanya baris dengan `gpa` terisi, bisa dibaca sebagai angka (koma desimal diganti titik), dan > 0 yang diambil. Skala dari `max_gpa`; bila kosong atau tidak sah, dianggap 4.
 */
export function gpaFactsFromRows(rows: unknown): GpaFact[] {
  // Bukan larik: kosong.
  if (!Array.isArray(rows)) return []
  // Wadah fakta IPK.
  const out: GpaFact[] = []
  // Telusuri tiap baris pendidikan.
  for (const raw of rows) {
    // Lewati elemen bukan objek.
    if (!raw || typeof raw !== 'object') continue
    // Perlakukan elemen sebagai kamus kunci-string.
    const r = raw as Record<string, unknown>
    // IPK sebagai angka (koma desimal diganti titik).
    const value = Number(String(r.gpa ?? '').replace(',', '.'))
    // Lewati bila IPK kosong, bukan angka sah, atau tidak positif.
    if (r.gpa === null || r.gpa === undefined || String(r.gpa).trim() === '' || !Number.isFinite(value) || value <= 0) continue
    // Skala IPK dari kolom `max_gpa`.
    const scale = Number(r.max_gpa)
    // Simpan nilai dan skala (skala 4 bila tidak sah).
    out.push({ value, scale: Number.isFinite(scale) && scale > 0 ? scale : 4 })
  }
  // Kembalikan semua IPK.
  return out
}

/**
 * educationPromptLines: membuat baris prompt pendidikan (paling banyak tiga baris) yang memuat gelar, bidang, institusi, rentang tahun, status "currently studying", dan IPK, supaya model tidak menyebut data itu "tidak ada di profil".
 *
 * Parameter: `rows` baris `education` (bentuk bebas). Nilai kembali: larik baris "- ...".
 */
/** Baris prompt pendidikan (paling banyak tiga), memuat IPK dan status studi supaya model tidak menyebutnya "tidak ada". */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function educationPromptLines(rows: unknown): string[] {
  // Bukan larik: tidak ada baris prompt pendidikan.
  if (!Array.isArray(rows)) return []
  // Daftar baris hasil.
  const lines: string[] = []
  // Telusuri paling banyak tiga baris pendidikan pertama (`slice(0, 3)`).
  for (const raw of rows.slice(0, 3)) {
    // Lewati elemen bukan objek.
    if (!raw || typeof raw !== 'object') continue
    // Perlakukan elemen sebagai kamus kunci-string.
    const r = raw as Record<string, unknown>
    // Pembantu `clean`: string dirapikan (spasi diratakan, dipangkas); bukan string menjadi kosong.
    const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
    // Gelar.
    const degree = clean(r.degree)
    // Bidang studi.
    const field = clean(r.field_of_study)
    // Institusi.
    const school = clean(r.institution)
    // Tanpa gelar dan tanpa institusi, baris tidak berguna: lewati.
    if (!degree && !school) continue
    // Tahun mulai (teks), atau kosong.
    const start = r.start_year ? String(r.start_year) : ''
    // Tahun selesai: "present" bila masih berjalan, tahun selesai bila ada, selain itu kosong.
    const end = r.is_current === true ? 'present' : r.end_year ? String(r.end_year) : ''
    // IPK baris ini (fakta pertama dari satu baris), atau undefined bila tak ada.
    const gpa = gpaFactsFromRows([r])[0]
    // Tiap bagian digabung dengan ", ". `.filter(Boolean)` membuang bagian kosong. Bagian: "gelar in bidang", institusi, "mulai to selesai" (tanda tanya bila tidak ada), "currently studying" (bila masih berjalan atau tanpa tahun selesai), dan "GPA nilai/skala" dengan dua desimal (`toFixed(2)`).
    const parts = [
      // Bagian 1: "gelar in bidang" (bagian kosong dibuang).
      [degree, field && `in ${field}`].filter(Boolean).join(' '),
      // Bagian 2: nama institusi.
      school,
      // Bagian 3: rentang tahun "mulai to selesai" ("?" bila salah satu kosong), atau kosong bila keduanya kosong.
      start || end ? `${start || '?'} to ${end || '?'}` : '',
      // Bagian 4: "currently studying" bila masih berjalan atau tahun selesai kosong.
      r.is_current === true || r.end_year == null ? 'currently studying' : '',
      // Bagian 5: "GPA nilai/skala" dengan dua desimal bila IPK ada.
      gpa ? `GPA ${gpa.value.toFixed(2)}/${gpa.scale.toFixed(2)}` : '',
    // `filter(Boolean)` membuang bagian kosong.
    ].filter(Boolean)
    // Satu baris butir: "- " diikuti bagian-bagian dipisah koma.
    lines.push(`- ${parts.join(', ')}`)
  }
  // Kembalikan baris pendidikan.
  return lines
}

/**
 * GPA_KEY: pola kata IPK dalam berbagai bentuk (ipk, gpa, cgpa, "ip kumulatif", "indeks prestasi (kumulatif)", "grade point average"). GPA_NUM: pola angka IPK, satu atau dua digit lalu pemisah desimal titik atau koma dan satu atau dua digit (mis. 3.79 atau 3,5); bagian desimal wajib ada, jadi angka bulat tidak dianggap IPK.
 */
const GPA_KEY = 'ipk|gpa|cgpa|ip\\s+kumulatif|indeks\\s+prestasi(?:\\s+kumulatif)?|grade\\s+point\\s+average|cumulative\\s+grade\\s+point\\s+average'
// Angka IPK: satu atau dua digit dengan pecahan satu atau dua digit (titik atau koma).
const GPA_NUM = '\\d{1,2}(?:[.,]\\d{1,2})'
/**
 * GPA_AFTER_RE: kata IPK lebih dulu lalu angka ("IPK 3.79", "GPA of 3.79"): kata IPK, paling banyak 24 karakter selain angka dan baris baru (diambil sesedikit mungkin), lalu angka (grup 2) yang tidak diikuti digit lagi. GPA_BEFORE_RE: angka lebih dulu lalu kata IPK ("3.79/4.00 GPA", "3,79 dari 4 IPK"), angka tidak didahului digit, titik, atau koma. Keduanya flag `giu`.
 */
const GPA_AFTER_RE = new RegExp(`\\b(?:${GPA_KEY})\\b([^\\d\\n]{0,24}?)(${GPA_NUM})(?!\\d)`, 'giu')
// Pola "angka dulu": angka IPK (opsional diikuti "/ skala" atau "dari/out of skala") lalu kata kunci IPK; tidak didahului digit atau pemisah desimal.
const GPA_BEFORE_RE = new RegExp(`(?<![\\d.,])(${GPA_NUM})(?:\\s*(?:/|dari|out of)\\s*\\d(?:[.,]\\d+)?)?\\s*(?:${GPA_KEY})\\b`, 'giu')
/**
 * REQUIREMENT_BEFORE dan REQUIREMENT_AFTER: tanda bahwa angka IPK adalah SYARAT lowongan, bukan klaim kandidat. Sebelum angka: minimal, minimum, at least, syarat, requirement, di atas, >=, dan sejenisnya. Sesudah angka: "or above", "atau di atas", "ke atas", "+", "and above". Bila terdeteksi, angka itu dilewati.
 */
const REQUIREMENT_BEFORE = /minimal|minimum|\bmin\b|at least|syarat|requirement|required|di atas|above|setidaknya|paling rendah|threshold|batas|>=|≥|lebih dari|exceed/i
// Penanda syarat sesudah angka: "or above", "or higher", "atau di atas", "ke atas", tanda tambah, dan sejenisnya.
const REQUIREMENT_AFTER = /^\s*(?:or above|or higher|or better|or more|atau di atas(?:nya)?|atau lebih|ke atas|keatas|\+|and above|dan di atas)/i

/**
 * gpaViolations: memeriksa IPK yang disebut pada satu kalimat terhadap data pendidikan.
 *
 * Parameter: `sentence` satu kalimat; `facts` daftar IPK pengguna. Nilai kembali: daftar pelanggaran 'gpa'.
 *
 * Aturan: angka dianggap cocok bila selisih dengan salah satu IPK pengguna kurang dari 0,005 (pembulatan dua desimal), atau dengan IPK yang dibulatkan satu desimal (3.79 boleh ditulis 3.8). Angka yang cocok kata syarat dilewati. Bila pengguna tidak punya IPK sama sekali, pesannya "tidak ada di data pendidikanmu"; bila ada tetapi berbeda, pesan menampilkan IPK sebenarnya.
 *
 * Kalau diubah: toleransi 0,005 dan pembulatan satu desimal adalah keputusan agar "3.8" untuk IPK 3.79 tidak dianggap karangan; menghapusnya membuat pembulatan wajar ditandai.
 */
function gpaViolations(sentence: string, facts: GpaFact[]): ClaimGuardViolation[] {
  // Daftar pelanggaran.
  const out: ClaimGuardViolation[] = []
  // Fungsi pembantu `check`: memeriksa satu angka IPK. `raw` angka seperti tertulis, `between` teks di sebelum atau di antara kata IPK dan angka (untuk mendeteksi syarat), `afterIdx` posisi sesudah angka (untuk mendeteksi "or above").
  const check = (raw: string, between: string, afterIdx: number) => {
    // Bila ada kata syarat sebelum angka (minimal, at least, syarat) atau penanda syarat sesudahnya: itu syarat lowongan, bukan klaim kandidat; abaikan.
    if (REQUIREMENT_BEFORE.test(between) || REQUIREMENT_AFTER.test(sentence.slice(afterIdx, afterIdx + 16))) return
    // Angka IPK yang tertulis (koma diganti titik).
    const n = Number(raw.replace(',', '.'))
    // Bukan angka sah: abaikan.
    if (!Number.isFinite(n)) return
    // Cocok bila ada satu IPK pengguna yang selisihnya < 0,005 dengan angka itu, atau dengan IPK itu dibulatkan ke satu desimal (`Math.round(f.value * 10) / 10`).
    const ok = facts.some((f) => Math.abs(n - f.value) < 0.005 || Math.abs(n - Math.round(f.value * 10) / 10) < 0.005)
    // Cocok dengan profil: tidak melanggar.
    if (ok) return
    // Catat pelanggaran:
    out.push({
      // jenis `gpa`,
      kind: 'gpa',
      // kalimat lengkap,
      sentence,
      // klaim: angka seperti tertulis,
      claim: raw,
      // kode: gpa dan angka.
      code: `gpa:${raw.replace(',', '.')}`,
      // Pesan untuk pengguna, tergantung data profil:
      message:
        // bila profil tidak punya IPK sama sekali,
        facts.length === 0
          // pesan: IPK ini tidak ada di data pendidikan;
          ? `IPK ${raw} tidak ada di data pendidikanmu.`
          // bila ada tapi berbeda, pesan menyebut IPK resmi dari profil (dua desimal).
          : `IPK ${raw} berbeda dari data pendidikanmu (${facts.map((f) => f.value.toFixed(2)).join(', ')}).`,
    })
  }
  // "Minimum GPA of 3.25/4.00" (syarat lowongan): kata syarat bisa tepat sebelum kata IPK atau GPA, atau di antaranya.
  // Bentuk "kata IPK dulu": teks yang diperiksa untuk syarat = 14 karakter sebelum kata IPK ditambah teks sela di antara kata IPK dan angka (`m[1]`).
  for (const m of sentence.matchAll(GPA_AFTER_RE)) {
    // Posisi awal kecocokan.
    const start = m.index ?? 0
    // Periksa angka grup 2 dengan konteks: 14 karakter sebelum kecocokan plus teks antara kata kunci dan angka, serta posisi akhir kecocokan.
    check(m[2], `${sentence.slice(Math.max(0, start - 14), start)} ${m[1]}`, start + m[0].length)
  }
  // Bentuk "angka dulu": teks syarat = 14 karakter sebelum angka.
  for (const m of sentence.matchAll(GPA_BEFORE_RE)) {
    // Ambil 14 karakter sebelum kecocokan sebagai konteks syarat.
    const before = sentence.slice(Math.max(0, (m.index ?? 0) - 14), m.index ?? 0)
    // Periksa angka grup 1 dengan konteks itu dan posisi akhir kecocokan.
    check(m[1], before, (m.index ?? 0) + m[0].length)
  }
  // Kembalikan semua pelanggaran IPK.
  return out
}

/**
 * MISSING_RE: mengenali pernyataan "data tidak ada di profil" dalam bahasa Indonesia ("tidak ada di profil", "belum tercantum di data") dan Inggris ("not listed in the profile", "isn't mentioned in your CV", "missing from the profile"). EDUCATION_TOPIC: kata topik pendidikan (mahasiswa, pendidikan, degree, universitas, graduat, student, dan sejenisnya). GPA_TOPIC: kata ipk, gpa, atau cgpa.
 */
const MISSING_RE =
  // Pola kalimat "data tidak ada di profil" dalam Indonesia dan Inggris: "tidak/belum ada tercantum/ditemukan ... di profil/data/cv" atau "not/isn't listed/mentioned/found ...".
  /(?:tidak|belum)\s+(?:ada|tercantum|tertulis|ditemukan|disebutkan|dicantumkan|terdapat|tersedia)\s+(?:di|dalam|pada)\s+(?:profil|data|cv)|(?:not|isn['’]t|aren['’]t)\s+(?:listed|mentioned|found|stated|included|present|provided|available|shown|in)\s*(?:in|on|from)?\s*(?:the |your |his |her |their )?(?:candidate(?:'s)? )?(?:profile|data|cv|resume)|missing from (?:the |your )?(?:profile|data)/i
// Pola topik pendidikan: mahasiswa, pendidikan, education, degree, gelar, universitas, jurusan, lulus, graduate, student, dan sejenisnya.
const EDUCATION_TOPIC = /status mahasiswa|tingkat akhir|fresh graduate|mahasiswa|pendidikan|education|degree|gelar|universitas|university|jurusan|lulus|graduat|student/i
// Pola topik IPK: ipk, gpa, cgpa.
const GPA_TOPIC = /\b(?:ipk|gpa|cgpa)\b/i

/**
 * missingFactViolations: menangkap kalimat yang menyatakan sebuah data "tidak ada di profil" padahal ada.
 *
 * Hanya berlaku bila kalimat cocok MISSING_RE DAN menyebut topik yang memang ada di fakta: IPK (bila `facts.gpa` tidak kosong), pendidikan (bila `facts.hasEducation`), atau nama bahasa pengguna. Mengembalikan paling banyak satu pelanggaran per kalimat dengan topik pertama.
 */
function missingFactViolations(sentence: string, facts: ClaimFacts): ClaimGuardViolation[] {
  // Bila kalimat tidak mengaku "data tidak ada", tidak ada pelanggaran jenis ini.
  if (!MISSING_RE.test(sentence)) return []
  // Daftar topik yang sebenarnya ADA di profil tetapi disebut tidak ada.
  const topics: string[] = []
  // Kalimat menyebut IPK dan profil punya IPK: topik `gpa`.
  if (facts.gpa && facts.gpa.length > 0 && GPA_TOPIC.test(sentence)) topics.push('gpa')
  // Kalimat menyebut pendidikan dan profil punya baris pendidikan: topik `education`.
  if (facts.hasEducation && EDUCATION_TOPIC.test(sentence)) topics.push('education')
  // Untuk tiap bahasa di profil...
  for (const l of facts.languages ?? []) {
    // ...bila nama bahasanya disebut di kalimat, topik `language:kunci`.
    if (new RegExp(`(?<![\\p{L}])${esc(l.name)}(?![\\p{L}])`, 'iu').test(sentence)) topics.push(`language:${l.key}`)
  }
  // Tidak ada topik yang bertentangan: tidak ada pelanggaran.
  if (topics.length === 0) return []
  // Kembalikan satu pelanggaran:
  return [
    // objek pelanggaran,
    {
      // jenis `missing_fact`,
      kind: 'missing_fact',
      // kalimat lengkap,
      sentence,
      // klaim: topik pertama,
      claim: topics[0],
      // kode pendek,
      code: `missing_fact:${topics[0]}`,
      // pesan: kalimat menyebut data ini tidak ada di profil, padahal ada.
      message: `Kalimat menyebut data "${topics[0]}" tidak ada di profil, padahal ada.`,
    },
  ]
}

// ───────────────────────────────────────────────────────────── gabungan

/**
 * findClaimGuardViolations: menjalankan semua pemeriksaan pada seluruh teks, kalimat demi kalimat.
 *
 * Parameter: `text` teks; `facts` paket fakta (null atau tanpa teks = tidak ada pelanggaran). Nilai kembali: daftar ClaimGuardViolation. Pemeriksaan yang datanya null atau tidak diisi dilewati.
 *
 * Langkah kerja: pecah teks dengan SENTENCE_SPLIT, pangkas, buang yang kosong; untuk tiap kalimat jalankan bahasa, IPK, tahun penghargaan (bila ada), dan "tidak ada di profil".
 */
/** Semua pelanggaran di `text`, kalimat demi kalimat. Pemeriksaan yang datanya `null` atau tidak diisi dilewati. */
export function findClaimGuardViolations(text: string, facts: ClaimFacts | null | undefined): ClaimGuardViolation[] {
  // Tanpa fakta atau teks kosong: tidak ada pemeriksaan.
  if (!facts || !text) return []
  // Daftar pelanggaran.
  const out: ClaimGuardViolation[] = []
  // Rantai: `split` memecah, `map(trim)` memangkas, `filter(Boolean)` membuang string kosong. Operator spread `out.push(...x)` menambahkan semua elemen hasil pemeriksaan.
  for (const sentence of text.split(SENTENCE_SPLIT).map((s) => s.trim()).filter(Boolean)) {
    // Bila ada data bahasa, periksa klaim bahasa.
    if (facts.languages) out.push(...languageViolations(sentence, facts.languages))
    // Bila ada data IPK, periksa klaim IPK.
    if (facts.gpa) out.push(...gpaViolations(sentence, facts.gpa))
    // Bila ada fakta penghargaan, periksa tahun penghargaan.
    if (facts.achievements && facts.achievements.length > 0) out.push(...achievementViolations(sentence, facts.achievements))
    // Selalu periksa klaim "data tidak ada" yang keliru.
    out.push(...missingFactViolations(sentence, facts))
  }
  // Kembalikan semua pelanggaran dari semua kalimat.
  return out
}

/**
 * applyClaimGuards: memperbaiki yang aman diperbaiki, lalu melaporkan sisanya.
 *
 * Parameter: `text` teks buatan model; `facts` paket fakta. Nilai kembali: `{ text, rewritten, violations }`: teks sesudah perbaikan, apakah ada yang ditulis ulang, dan pelanggaran yang MASIH tersisa pada teks hasil perbaikan.
 *
 * Langkah kerja:
 *   1. Tulis ulang klaim bahasa yang melebihi profil (`rewriteLanguageOverclaims`).
 *   2. Bila ada data pengalaman: pada kalimat bernuansa teknologi, klaim "N years of experience in <bidang teknologi>" yang melebihi tahun pengalaman TEKNIS pengguna diganti menjadi "about X years" (atau dihapus angkanya bila X < 1), supaya total pengalaman kerja tidak dilekatkan pada bidang teknis.
 *   3. Untuk gelar yang masih ditempuh: "I hold/earned/graduated with a Bachelor..." menjadi "I am currently pursuing a Bachelor..." (juga versi Indonesia "Saya memiliki gelar" menjadi "Saya sedang menempuh gelar").
 *   4. Buang ", and I am still studying" bila kalimat "currently pursuing" sudah ada.
 *   5. Periksa teks hasil perbaikan dengan `findClaimGuardViolations`.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: bagian ini berstatus BEKU (penanda STATUS UAT-064 tepat di bawah komentar ini). Menghapus langkah 2 mengembalikan masalah "3 tahun pengalaman teknis" padahal hanya 1,3 tahun yang teknis.
 */
/** Tulis ulang yang bisa ditulis ulang (kemahiran bahasa), lalu laporkan sisanya. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function applyClaimGuards(text: string, facts: ClaimFacts | null | undefined): { text: string; rewritten: boolean; violations: ClaimGuardViolation[] } {
  // Tanpa fakta: kembalikan teks apa adanya tanpa pelanggaran.
  if (!facts) return { text, rewritten: false, violations: [] }
  // Tulis ulang bahasa hanya bila data bahasa tersedia (`facts.languages` bukan null); jika tidak, teks dibiarkan dengan `changed: false`.
  const r = facts.languages ? rewriteLanguageOverclaims(text, facts.languages) : { text, changed: false }
  // Teks kerja hasil penulisan ulang bahasa.
  let guarded = r.text
  // Bila ada fakta pengalaman:
  if (facts.experience) {
    // `tech`: kata-kata bidang teknologi (software, developer, full-stack, blockchain, AI, QA, Python, ...). Hanya kalimat yang memuat salah satunya diperiksa klaim tahun pengalamannya.
    const tech = /\b(?:software|develop(?:er|ment)?|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|machine learning|QA|SDET|testing|engineer(?:ing)?|Python|JavaScript|programming|ERP|teknologi|perangkat lunak|pemrograman)\b/i
    // Teks dipecah di baris baru atau akhir kalimat; tanda kurung pada pola membuat pemisah ikut tersimpan di larik, jadi `join('')` di akhir menyusun teks persis seperti semula bila tidak ada yang berubah. Tiap bagian diproses sendiri.
    guarded = guarded.split(/(\n|(?<=[.!?])\s+)/).map((part) => {
      // Bagian bukan konteks teknologi dikembalikan apa adanya.
      if (!tech.test(part)) return part
      // Pola klaim lama pengalaman: angka (boleh desimal), "year(s)" atau "tahun", lalu "of experience" atau "pengalaman" (kata "of" dan "work" opsional). Callback menerima (match, n, unit, suffix, offset): teks cocok, angka, satuan, akhiran, dan posisinya di dalam bagian itu.
      return part.replace(/\b(\d+(?:\.\d+)?)\s+(years?|tahun)(\s+(?:of\s+)?(?:work\s+)?(?:experience|pengalaman)|\s+pengalaman)/gi, (match, n: string, unit: string, suffix: string, offset: number) => {
        // Teks sesudah klaim. Klaim hanya diubah bila sesudahnya ada penanda bidang ("in", "across", "di bidang", ...) dan kata teknologi; selain itu dikembalikan apa adanya (itu bisa pengalaman total, bukan teknis).
        const following = part.slice(offset + match.length)
        // Klaim hanya diubah bila sesudahnya ada konteks teknis ("in", "across", "di bidang", dan sejenisnya) dan kata teknologi; selain itu dikembalikan.
        if (!/^\s*,?\s*(?:across|in|with|mostly\s+in|and\s+I\s+work\s+in|di\s+bidang|dalam|sebagai)\b/i.test(following) || !tech.test(following)) return match
        // Bila angka yang ditulis tidak melebihi tahun pengalaman teknis, tidak ada yang perlu diubah. Tanda seru `!` pada `facts.experience!` = non-null assertion (pemeriksaan `if (facts.experience)` sudah dilakukan di luar callback).
        if (Number(n) <= facts.experience!.relevantYears) return match
        // Tahun teknis dibulatkan ke bawah; tambahan 1/365 kecil menjaga nilai yang sangat dekat di bawah bilangan bulat (hasil hitung hari) tidak turun satu tahun karena pembulatan floating point.
        const years = Math.floor(facts.experience!.relevantYears + 1 / 365)
        // Bila tahun teknis kurang dari 1, ganti jadi "pengalaman" atau "experience"; kalau tidak, tulis "sekitar N tahun" atau "about N year(s)" dengan sisa kalimat dipertahankan.
        return years < 1 ? (unit.toLowerCase().startsWith('tahun') ? 'pengalaman' : 'experience') : (unit.toLowerCase().startsWith('tahun') ? `sekitar ${years} tahun${suffix}` : `about ${years} ${years === 1 ? 'year' : 'years'}${suffix}`)
      })
    // Gabungkan lagi semua bagian menjadi satu teks.
    }).join('')
  }
  // Untuk tiap gelar yang masih ditempuh. `?? []` memakai larik kosong bila datanya tidak ada.
  for (const degree of facts.currentDegrees ?? []) {
    // Pola Inggris: "I hold / have earned / earned / graduated with" + "a/an/my" + nama gelar (di-escape, tidak diikuti huruf). Diganti menjadi "I am currently pursuing $1 $2" (`$1` dan `$2` = isi grup 1 dan 2).
    const pattern = new RegExp(`\\bI\\s+(?:hold|have\\s+earned|earned|graduated\\s+with)\\s+(a|an|my)\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    // Ganti "I hold/earned ... gelar" menjadi "I am currently pursuing ...".
    guarded = guarded.replace(pattern, 'I am currently pursuing $1 $2')
    // Pola Indonesia: "Saya memiliki / meraih / telah meraih / lulus dengan gelar" + nama gelar. Diganti "Saya sedang menempuh gelar $1".
    const indonesian = new RegExp(`\\bSaya\\s+(?:memiliki|meraih|telah\\s+meraih|lulus\\s+dengan)\\s+gelar\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    // Ganti "Saya memiliki/meraih ... gelar" menjadi "Saya sedang menempuh gelar ...".
    guarded = guarded.replace(indonesian, 'Saya sedang menempuh gelar $1')
  }
  // Bila teks sudah memuat "currently pursuing", frasa ", and I am still studying" dibuang karena berulang; bila tidak, dibiarkan (callback mengembalikan teks asli `m`).
  guarded = guarded.replace(/,?\s+and I am still studying\b/gi, (m) => /currently pursuing/i.test(guarded) ? '' : m)
  // `rewritten` benar bila langkah bahasa mengubah sesuatu, atau teks akhir berbeda dari hasil langkah bahasa. `violations` dihitung dari teks yang SUDAH diperbaiki.
  return { text: guarded, rewritten: r.changed || guarded !== r.text, violations: findClaimGuardViolations(guarded, facts) }
}

/**
 * dropViolatingSentences: membuang kalimat yang melanggar dari teks pendek seperti strategi (`aiNotes`).
 *
 * Parameter: `text` teks; `violations` hasil pemeriksaan. Nilai kembali: teks tanpa kalimat bermasalah; paragraf dan jeda baris lain tidak berubah. Tanpa pelanggaran, teks dikembalikan apa adanya.
 *
 * Langkah kerja: kumpulkan kalimat bermasalah ke sebuah Set; pecah teks per baris lalu per kalimat; saring yang ada di Set; sambung lagi; buang baris kosong beruntun; `trim()`.
 */
/** Buang kalimat yang melanggar dari teks pendek seperti strategi (`aiNotes`). Paragraf dan jeda baris lain tidak berubah. */
export function dropViolatingSentences(text: string, violations: ClaimGuardViolation[]): string {
  // Tidak ada pelanggaran: kembalikan teks apa adanya.
  if (violations.length === 0) return text
  // Himpunan kalimat pelanggaran.
  const bad = new Set(violations.map((v) => v.sentence))
  // Mulai dari teks lengkap.
  return text
    // Pecah menjadi baris.
    .split('\n')
    // Untuk tiap baris:
    .map((line) =>
      // ambil baris itu,
      line
        // pecah menjadi kalimat,
        .split(/(?<=[.!?])\s+/)
        // buang kalimat yang termasuk himpunan pelanggaran,
        .filter((s) => !bad.has(s.trim()))
        // gabung lagi dengan spasi.
        .join(' ')
    )
    // Saring baris: pertahankan baris yang berisi, atau baris kosong yang sebelumnya bukan kosong (supaya jeda paragraf tunggal terjaga tetapi baris kosong beruntun dihapus). `all[i - 1]?.trim() ?? ''` aman untuk baris pertama.
    .filter((line, i, all) => line.trim() !== '' || (all[i - 1]?.trim() ?? '') !== '')
    // Gabungkan baris dengan baris baru.
    .join('\n')
    // Pangkas spasi tepi.
    .trim()
}

/**
 * experienceFacts: menghitung total tahun kerja dan tahun kerja teknis dari baris `work_experiences`.
 *
 * Parameter: `rows` baris riwayat kerja. Nilai kembali: `{ totalYears, relevantYears }` atau `null` bila tidak ada rentang tanggal sah. Komentar lama: durasi adalah gabungan rentang tanggal yang sah; tanggal tidak dikenal dikeluarkan, tidak pernah ditebak.
 *
 * Langkah kerja: (1) tolak masukan yang bukan larik atau barisnya tidak punya kolom role_title atau description; (2) tiap baris yang tanggalnya sah (`Date.parse`, mulai < selesai, selesai dibatasi sampai sekarang) dicatat sebagai rentang; (3) rentang dianggap teknis bila judul tidak cocok `nonTech` dan judul + deskripsi cocok `tech`; (4) rentang digabung (yang tumpang tindih tidak dihitung dua kali) dan panjangnya dibagi 365,2425 hari untuk menjadi tahun.
 *
 * Kalau diubah: bagian ini berstatus BEKU (penanda STATUS UAT-064 di bawah). Daftar kata `tech` menentukan peran mana yang dihitung sebagai pengalaman teknis; mengubahnya mengubah angka "pengalaman teknis" di prompt.
 */
/** Durations are unions of valid date ranges; unknown dates are excluded, never guessed. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function experienceFacts(rows: unknown): { totalYears: number; relevantYears: number } | null {
  // Bukan larik: tidak ada fakta.
  if (!Array.isArray(rows)) return null
  // Bila ada baris tetapi tidak ada satu pun yang berbentuk riwayat kerja (tidak punya role_title atau description), jangan menghitung apa-apa: kembalikan null.
  if (rows.length > 0 && !rows.some((r) => r && typeof r === 'object' && ('role_title' in r || 'description' in r))) return null
  // Rentang semua peran (milidetik).
  const all: Array<[number, number]> = []
  // Rentang peran teknis.
  const technical: Array<[number, number]> = []
  // `tech`: kata yang menandai peran teknis pada judul atau deskripsi (software, developer, engineer, programmer, full-stack, blockchain, AI, ML, QA, data, IT, ERP, system, ...). `nonTech` di bawah mengecualikan judul tertentu yang jelas bukan teknis (fitness coach, student staff, marketing office).
  const tech = /\b(?:software|developer|development|engineer|programmer|programming|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|ML|QA|SDET|tester|testing|data|IT|informatics|information systems|teaching assistant IS|ERP|tech|system|lead dev)\b/i
  // Pola peran yang dikecualikan sebagai teknis (fitness coach, student staff, marketing office).
  const nonTech = /\b(?:fitness coach|student staff|marketing office)\b/i
  // Waktu sekarang (ms).
  const now = Date.now()
  // Telusuri tiap baris peran.
  for (const raw of rows) {
    // Lewati elemen bukan objek.
    if (!raw || typeof raw !== 'object') continue
    // Perlakukan elemen sebagai kamus kunci-string.
    const row = raw as Record<string, unknown>
    // Waktu mulai (ms) dari teks tanggal.
    const start = Date.parse(String(row.start_date ?? ''))
    // Peran yang masih berjalan (`is_current`) berakhir sekarang; selain itu tanggal selesai di-parse. `Date.parse` mengembalikan NaN untuk teks tidak sah; baris seperti itu dibuang oleh pemeriksaan `Number.isFinite` di bawah.
    const end = row.is_current === true ? now : Date.parse(String(row.end_date ?? ''))
    // Lewati bila mulai atau selesai tak sah, atau selesai tidak sesudah mulai.
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    // Rentang dibatasi paling jauh sampai sekarang, supaya tanggal selesai di masa depan tidak menambah pengalaman.
    const interval: [number, number] = [start, Math.min(end, now)]
    // Rentang kosong sesudah dibatasi: lewati.
    if (interval[1] <= start) continue
    // Masukkan ke rentang semua peran.
    all.push(interval)
    // Jabatan peran.
    const title = String(row.role_title ?? '')
    // Bila jabatan bukan peran yang dikecualikan dan jabatan atau deskripsi memuat kata teknis, masukkan juga ke rentang teknis.
    if (!nonTech.test(title) && tech.test(title + ' ' + String(row.description ?? ''))) technical.push(interval)
  }
  // Tidak ada rentang sah: tidak ada fakta.
  if (!all.length) return null
  // Fungsi pembantu: menjumlahkan panjang gabungan rentang (dalam tahun). Urutkan menurut awal; lalu gabungkan: rentang yang mulai SESUDAH akhir rentang berjalan menutup rentang lama (panjangnya ditambahkan) dan memulai yang baru, sedangkan yang beririsan memperpanjang akhir rentang berjalan (`Math.max`). Nilai awal start dan end = 0 sehingga rentang pertama tidak menambah panjang apa pun.
  const years = (intervals: Array<[number, number]>) => {
    // Urutkan rentang menurut waktu mulai.
    intervals.sort((a, b) => a[0] - b[0])
    // Total ms, mulai gabungan, akhir gabungan.
    let total = 0, start = 0, end = 0
    // Telusuri tiap rentang `[a, b]` (destructuring).
    for (const [a, b] of intervals) {
      // Rentang terpisah dari gabungan sebelumnya: tutup dan tambahkan panjangnya, mulai baru; kalau tumpang tindih, perpanjang akhir.
      if (a > end) { total += end - start; start = a; end = b } else end = Math.max(end, b)
    }
    // Rentang terakhir ditambahkan, lalu milidetik dibagi (365,2425 hari x 86.400.000 ms per hari) = tahun rata-rata kalender Gregorian.
    return (total + end - start) / (365.2425 * 86400000)
  }
  // Kembalikan total tahun semua peran dan tahun peran teknis (gabungan tanpa tumpang tindih).
  return { totalYears: years(all), relevantYears: years(technical) }
}

/**
 * buildClaimFacts: merakit satu paket ClaimFacts dari baris database.
 *
 * Parameter: `rows` berisi `skills` (user_skills), `education`, `achievements`, dan `workExperiences`, semuanya opsional dan bentuk bebas. Nilai kembali: ClaimFacts dengan bahasa, IPK, tahun penghargaan, `hasEducation`, ditambah `experience` dan `currentDegrees` HANYA bila ada isinya.
 *
 * Kalau diubah: bagian ini berstatus BEKU (penanda STATUS UAT-064 di bawah). Gelar dianggap "masih ditempuh" bila `is_current === true` atau tahun selesai kosong (`end_year == null`).
 */
/** Satu paket fakta dari baris database: `user_skills`, `education`, dan `achievements`. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function buildClaimFacts(rows: { skills?: unknown; education?: unknown; achievements?: unknown; workExperiences?: unknown }): ClaimFacts {
  // Baris pendidikan bila larik, selain itu larik kosong.
  const education = Array.isArray(rows.education) ? rows.education : []
  // Fakta pengalaman hanya bila ada baris pengalaman kerja; selain itu null.
  const experience = Array.isArray(rows.workExperiences) && rows.workExperiences.length ? experienceFacts(rows.workExperiences) : null
  // Gelar yang masih ditempuh: baris pendidikan dengan `is_current === true` atau tanpa tahun selesai; diambil nama gelarnya (dipangkas), yang kosong dibuang. `(e: any)` melonggarkan tipe karena baris berasal dari database.
  const currentDegrees = education.filter((e: any) => e && (e.is_current === true || e.end_year == null)).map((e: any) => typeof e.degree === 'string' ? e.degree.trim() : '').filter(Boolean)
  // Kembalikan paket fakta:
  return {
    // bahasa dari `user_skills`,
    languages: languageFactsFromRows(rows.skills),
    // IPK dari pendidikan,
    gpa: gpaFactsFromRows(education),
    // tahun penghargaan,
    achievements: achievementYearFacts(rows.achievements),
    // apakah ada baris pendidikan,
    hasEducation: education.length > 0,
    // Spread bersyarat: bila `experience` ada, kuncinya ditambahkan ke objek; bila tidak, spread objek kosong tidak menambah apa pun. Dengan begitu kunci opsional hanya ada bila ada isinya (bukan `undefined`).
    ...(experience ? { experience } : {}),
    // Gelar yang sedang ditempuh disertakan hanya bila ada.
    ...(currentDegrees.length ? { currentDegrees } : {}),
  }
}

/**
 * claimGuardRules: membuat daftar aturan prompt (bahasa Inggris, seperti prompt lain) sesuai data yang tersedia, supaya model dicegah melanggar sejak awal (pemeriksa di atas menangkap sisanya).
 *
 * Parameter: `facts` paket fakta (null = tanpa aturan). Nilai kembali: larik kalimat aturan: total vs teknis pengalaman, gelar yang masih ditempuh, tingkat bahasa (atau "tidak ada bahasa yang terdaftar"), tahun penghargaan, dan larangan menyebut data pendidikan tidak ada serta larangan menyajikan syarat lowongan sebagai fakta kandidat.
 *
 * Kalau diubah: bagian ini berstatus BEKU (penanda STATUS UAT-064 di bawah). Aturan ini dipasang di prompt lalu dicek lagi oleh `findClaimGuardViolations`; mengubah kata-katanya perlu diikuti tes di backend dan worker.
 */
/** Aturan prompt (Bahasa Inggris, seperti prompt lain) sesuai data yang tersedia. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function claimGuardRules(facts: ClaimFacts | null | undefined): string[] {
  // Tanpa fakta: tidak ada aturan prompt.
  if (!facts) return []
  // Daftar aturan (kalimat Inggris untuk prompt).
  const rules: string[] = []
  // Aturan pengalaman: sebut total tahun kerja dan tahun teknis (satu desimal lewat `toFixed(1)`), dan larang menempelkan total pengalaman pada bidang teknis.
  if (facts.experience) rules.push(`Total work experience: ${facts.experience.totalYears.toFixed(1)} years; technical experience: ${facts.experience.relevantYears.toFixed(1)} years. Never attribute total work experience to a technical field; use only technical experience for technical claims.`)
  // Aturan gelar yang sedang ditempuh: tulis "currently pursuing", jangan mengaku sudah memegang atau lulus.
  if (facts.currentDegrees?.length) rules.push('Currently studying (expected graduation unknown when no end year is provided). For degrees currently being studied, say currently pursuing; never claim to hold, have earned or have graduated with them.')
  // Bila ada data bahasa:
  if (facts.languages) {
    // tambahkan aturan bahasa:
    rules.push(
      // bila ada bahasa di profil,
      facts.languages.length > 0
        // aturan: jelaskan tiap bahasa persis sesuai tingkat (fluent, native hanya tingkat 4 sampai 5, native hanya 5; tingkat 3 working);
        ? 'Language ability: describe each language exactly at the level listed above. Say "fluent", "native" or "bilingual" only for level 4-5 ("native" only for level 5). Describe level 3 as working or intermediate proficiency, and level 1-2 as basic. Never mention a language that is not listed.'
        // bila profil tanpa bahasa, aturan: jangan mengklaim kefasihan bahasa apa pun.
        : 'Language ability: the candidate data lists no languages. Do not claim fluency or any proficiency level in any language.'
    )
  }
  // Bila ada fakta penghargaan:
  if (facts.achievements && facts.achievements.length > 0) {
    // aturan tahun: pakai tahun resmi penghargaan dari daftar; jangan tahun lain.
    rules.push('Dates: when you mention an award or publication, use the year shown for it in the achievements list. Never use a different year.')
  }
  // Bila ada pendidikan atau IPK:
  if (facts.gpa || facts.hasEducation) {
    // tambahkan aturan pendidikan:
    rules.push(
      // aturan: jangan menyebut pendidikan, IPK, atau status mahasiswa tidak ada di profil; tulis IPK persis seperti terdaftar; jangan menyajikan syarat lowongan sebagai milik kandidat.
      'Education: if the candidate data lists education, a GPA or a student status, never say it is missing from the profile. State a GPA only exactly as listed. Never present a requirement from the job posting (for example a minimum GPA) as a fact about the candidate.'
    )
  }
  // Kembalikan semua aturan.
  return rules
}

/**
 * violationCodes: daftar kode alasan unik dari sebuah daftar pelanggaran (`new Set` membuang kode kembar, spread mengubahnya jadi larik). Dipakai sebagai `reasons` pada pemeriksa esai.
 */
/** Kode alasan untuk daftar penolakan (mis. `reasons` pemeriksa esai). */
export const violationCodes = (violations: ClaimGuardViolation[]): string[] => [...new Set(violations.map((v) => v.code))]
