/**
 * services/claim-guards.ts: penjaga klaim deterministik (tanpa model AI) untuk teks buatan AI.
 *
 * PERAN FILE
 * Model AI yang diminta menulis surat lamaran, strategi, atau jawaban formulir kadang menulis klaim yang tidak didukung
 * data pengguna: "fluent in English" padahal tingkat bahasanya 3 dari 5, tahun penghargaan salah, IPK mengambil angka
 * syarat lowongan, atau menyatakan "IPK tidak ada di profil" padahal ada. File ini memeriksa teks hasil model dengan
 * regex dan aturan tetap, lalu (a) menulis ulang klaim kemahiran bahasa yang berlebihan, (b) menandai pelanggaran
 * lain sebagai `ClaimGuardViolation` agar pemanggil menolak atau menyaring teksnya, dan (c) menyediakan aturan prompt
 * dan baris konteks supaya model sejak awal tidak mengarang. Semuanya murni (tidak memanggil model, DB, atau jaringan).
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/ai.ts (prefix `/api/ai`, rute POST /cover-letter) memanggil `buildClaimFacts`, `educationPromptLines`, dan
 *   `applyClaimGuards` langsung; bila ada pelanggaran, rute membalas 502 `unsupported_claims`.
 * - services/ai-pipeline.service.ts (dipakai api/routes/ai.ts dan api/routes/approval.ts) memakai `applyClaimGuards`,
 *   `claimGuardRules`, `languagePromptLines`, `violationCodes`, `withCanonicalAchievementYears` saat menulis surat,
 *   strategi, dan esai; pelanggaran menjadi alasan penolakan hasil model sehingga model diminta mengulang.
 * - services/extension-planner.ts (dipakai api/routes/extension.ts, prefix `/api/extension`, dan api/routes/automation.ts)
 *   membangun `ClaimFacts` untuk jawaban isian formulir lewat ekstensi, dan lewat services/essay-grounding.ts
 *   (`findClaimGuardViolations`) memeriksa esai.
 * - services/approval-regenerate.service.ts (dipakai api/routes/approval.ts, rute POST /:id/regenerate) memakai
 *   `buildClaimFacts` dan `applyClaimGuards` saat surat lamaran ditulis ulang.
 * - services/approval-answers.service.ts (dipakai api/routes/approval.ts) memakai `buildClaimFacts`,
 *   `educationPromptLines`, `withCanonicalAchievementYears` untuk jawaban AI "Mengapa tertarik".
 * - File ini tidak mengimpor modul proyek lain. Ada salinan identik untuk Supabase Edge Function di
 *   applify-smart-job-applications/supabase/functions/_shared/claim-guards.ts; tests/claim-guards.test.ts memeriksa keduanya sama.
 *   Jadi setiap perubahan di sini harus disalin ke sana (komentar lama di bawah juga menyebut ini).
 *
 * ANALOGI LARAVEL
 * Mirip kumpulan validator khusus (Rule / FormRequest) yang memeriksa teks, bukan input form: tiap fungsi `...Violations`
 * adalah satu aturan validasi, `findClaimGuardViolations` adalah `Validator::make(...)->errors()`.
 *
 * DAFTAR ISI
 * 1. Kemahiran bahasa: LANGUAGE_ALIASES dan regex turunannya, languageFactsFromRows, languagePromptLines, langMatches,
 *    languageViolations, rewriteLanguageOverclaims.
 * 2. Tahun penghargaan: canonicalAchievementYear, withCanonicalAchievementYears, achievementYearFacts, achievementViolations.
 * 3. IPK dan pernyataan "tidak ada di profil": gpaFactsFromRows, educationPromptLines, gpaViolations, missingFactViolations.
 * 4. Gabungan: findClaimGuardViolations (periksa), applyClaimGuards (tulis ulang lalu periksa), dropViolatingSentences,
 *    experienceFacts, buildClaimFacts, claimGuardRules, violationCodes.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa pakai regex, bukan model AI kedua untuk memeriksa? Karena deterministik, gratis, cepat, dan hasilnya sama setiap
 *    kali (bisa diuji unit). Kelemahannya: hanya menangkap pola yang sudah diketahui (bahasa, IPK, tahun penghargaan).
 * 2. Apa yang terjadi bila data pengguna tidak tersedia? Properti `ClaimFacts` bernilai `null`/tidak diisi artinya
 *    pemeriksaan itu DILEWATI; larik kosong artinya datanya ada tetapi kosong, jadi klaim apa pun dianggap tidak berdasar.
 * 3. Kenapa kalimat yang melanggar kadang ditulis ulang, kadang ditolak? Hanya bentuk sederhana
 *    "<am/is/are> fluent in X and Y" yang aman ditulis ulang otomatis; bentuk lain ditolak lewat violations.
 * 4. Apa arti regex dengan `\p{L}` dan flag `u`? `\p{L}` = satu huruf Unicode apa pun (termasuk beraksen);
 *    flag `u` wajib agar `\p{...}` dan lookbehind bekerja per karakter Unicode.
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
 * Satu bahasa yang dikuasai pengguna, hasil membaca baris `user_skills`. `name` = nama seperti di profil, `key` = nama baku
 * huruf kecil (misalnya "english") untuk dibandingkan, `level` = tingkat 1 sampai 5.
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
 * Satu IPK: `value` = nilainya (misalnya 3.79), `scale` = skala maksimum (misalnya 4; bawaan 4 bila kolom `max_gpa` kosong).
 */
export interface GpaFact {
  value: number
  scale: number
}

/**
 * Satu penghargaan/publikasi beserta tahun yang BENAR dan frasa kunci (`keys`) untuk mengenalinya di dalam teks.
 */
export interface AchievementYearFact {
  title: string
  /** Tahun yang dipakai surat: tahun di judul, tahun di deskripsi di samping nama penyelenggara, lalu tahun tanggal. */
  year: string
  /** Frasa (huruf kecil, tanpa tanda baca) yang menandai penghargaan ini di teks. */
  keys: string[]
}

/**
 * Himpunan fakta pengguna yang dipakai untuk memeriksa teks AI. Properti opsional (`?`) bisa `null` atau tidak ada:
 * artinya pemanggil tidak punya data itu, jadi pemeriksaan terkait dilewati (bukan dianggap salah). `string[] | null`
 * = larik string atau null (union type).
 * - experience: total tahun kerja dan tahun kerja teknis (dari `experienceFacts`).
 * - currentDegrees: gelar yang sedang ditempuh (belum lulus), dipakai agar surat tidak menulis "I hold a ...".
 * - languages, gpa, achievements: lihat tipe masing-masing. hasEducation: ada baris pendidikan atau tidak.
 */
/**
 * Data yang boleh dijadikan dasar klaim. `null` atau tidak diisi = data itu tidak tersedia bagi pemanggil, jadi
 * pemeriksaannya dilewati. Larik kosong = datanya ada tetapi kosong (klaim apa pun tentangnya tidak berdasar).
 */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export interface ClaimFacts {
  experience?: { totalYears: number; relevantYears: number } | null
  currentDegrees?: string[] | null
  languages?: LanguageFact[] | null
  gpa?: GpaFact[] | null
  achievements?: AchievementYearFact[] | null
  /** Ada baris pendidikan di profil (dasar pemeriksaan pernyataan "tidak ada di profil"). */
  hasEducation?: boolean
}

/**
 * Jenis pelanggaran: tingkat bahasa, IPK, tahun penghargaan, atau pernyataan "fakta tidak ada di profil".
 */
export type ClaimGuardKind = 'language_level' | 'gpa' | 'achievement_year' | 'missing_fact'

/**
 * Satu pelanggaran yang ditemukan: jenis, kalimat lengkap, bagian yang diklaim, kode pendek (untuk daftar alasan
 * penolakan), dan pesan Bahasa Indonesia untuk catatan ke pengguna.
 */
export interface ClaimGuardViolation {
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
 * Normalisasi teks supaya perbandingan tidak peka bentuk huruf dan tanda baca.
 * Langkah: (1) `normalize('NFKC')` menyatukan bentuk karakter Unicode yang setara (misalnya huruf lebar penuh); (2) huruf kecil;
 * (3) `replace(/[^\p{L}\p{N}]+/gu, ' ')` mengganti setiap deretan karakter yang BUKAN huruf (`\p{L}`) dan BUKAN angka
 * (`\p{N}`) dengan satu spasi (`[^...]` = kelas terbalik, `+` = satu atau lebih, flag `g` = semua kemunculan, `u` = mode
 * Unicode); (4) `trim`. Contoh: "ICIC-APTIKOM!" menjadi "icic aptikom".
 */
const norm = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/**
 * Meloloskan (escape) karakter khusus regex supaya teks biasa aman dimasukkan ke `new RegExp(...)`.
 * Pola `/[.*+?^${}()|[\]\\]/g` = kelas karakter yang berisi . * + ? ^ $ { } ( ) | [ ] dan backslash; tiap yang cocok diganti
 * `'\\$&'` = satu backslash diikuti teks yang cocok (`$&` = isi kecocokan). Contoh: "a.b" menjadi "a\.b".
 * Kalau diubah: tanpa fungsi ini, nama penyelenggara seperti "C++ Club" membuat regex rusak atau cocok ke hal yang salah.
 */
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * Pemisah kalimat untuk `text.split(...)`: `(?<=[.!?])\s+` = spasi yang didahului titik, tanda seru, atau tanda tanya
 * (`(?<=...)` = lookbehind: hanya memeriksa, tidak ikut dipotong); `|` = atau; `\n+` = satu atau lebih baris baru.
 * Konsekuensi: titik pada singkatan (misalnya "B.Sc. in ...") yang diikuti spasi juga memotong kalimat, karena pola tidak mengenal singkatan.
 */
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/

// ───────────────────────────────────────────────────────────── 1. kemahiran bahasa

/**
 * Kamus nama bahasa: pasangan [kunci baku, daftar alias dalam Inggris/Indonesia]. Contoh `['english', ['english', 'inggris',
 * 'bahasa inggris']]`. Tipe `ReadonlyArray<readonly [string, readonly string[]]>` = array yang tidak boleh diubah, berisi
 * tuple (pasangan tetap) berisi satu string dan satu array string yang juga tidak boleh diubah.
 * Kalau diubah: menambah bahasa baru di sini otomatis ikut dikenali semua regex di bawah, karena regex dibangun dari kamus ini.
 */
const LANGUAGE_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['english', ['english', 'inggris', 'bahasa inggris']],
  ['indonesian', ['indonesian', 'bahasa indonesia', 'indonesia']],
  ['mandarin', ['mandarin', 'chinese', 'bahasa mandarin', 'tionghoa', 'cina', 'bahasa cina', 'putonghua']],
  ['japanese', ['japanese', 'jepang', 'bahasa jepang']],
  ['korean', ['korean', 'korea', 'bahasa korea']],
  ['german', ['german', 'jerman', 'bahasa jerman']],
  ['french', ['french', 'prancis', 'perancis', 'bahasa prancis']],
  ['spanish', ['spanish', 'spanyol', 'bahasa spanyol']],
  ['arabic', ['arabic', 'arab', 'bahasa arab']],
  ['dutch', ['dutch', 'belanda', 'bahasa belanda']],
  ['javanese', ['javanese', 'jawa', 'bahasa jawa']],
  ['malay', ['malay', 'melayu', 'bahasa melayu']],
  ['hindi', ['hindi']],
  ['thai', ['thai']],
  ['russian', ['russian', 'rusia']],
  ['portuguese', ['portuguese', 'portugis']],
  ['italian', ['italian', 'italia']],
  ['vietnamese', ['vietnamese']],
]

/**
 * Meratakan kamus menjadi daftar pasangan [alias, kunci] lalu mengurutkan dari alias TERPANJANG.
 * Langkah: `flatMap` = untuk tiap [kunci, nama-nama] hasilkan array pasangan lalu ratakan; `[n, key] as const` membuat tuple
 * yang tidak bisa berubah; `.sort((a, b) => b[0].length - a[0].length)` mengurutkan menurut panjang alias menurun.
 * Kenapa terpanjang dulu: pada regex alternasi (`a|b`), mesin mencoba alternatif dari kiri dan memakai yang pertama cocok,
 * jadi "bahasa inggris" harus dicoba sebelum "inggris" agar tidak terpotong.
 */
const ALIASES_LONGEST_FIRST = LANGUAGE_ALIASES.flatMap(([key, names]) => names.map((n) => [n, key] as const)).sort((a, b) => b[0].length - a[0].length)
/**
 * Peta alias -> kunci baku (misalnya "inggris" -> "english"). `new Map<string, string>(...)` membangun Map dari daftar pasangan.
 */
const ALIAS_TO_KEY = new Map<string, string>(ALIASES_LONGEST_FIRST.map(([n, k]) => [n, k]))
/**
 * Pecahan regex (masih berupa string, belum RegExp) berisi semua alias dipisah `|`. `esc(n)` meloloskan karakter khusus,
 * `.replace(/ /g, '\\s+')` mengganti spasi di alias menjadi `\s+` (satu atau lebih spasi/tab) supaya "bahasa  inggris"
 * dengan spasi ganda tetap cocok. Backslash ditulis ganda karena ini string JavaScript.
 */
const LANG_ALT = ALIASES_LONGEST_FIRST.map(([n]) => esc(n).replace(/ /g, '\\s+')).join('|')
/**
 * Pecahan regex: pemisah antar nama bahasa dalam daftar. Dua pilihan:
 * (a) `\s*[,&/]\s*(?:(?:and|dan)\s+)?` = spasi opsional, satu dari `,` `&` `/`, spasi opsional, lalu opsional kata "and"/"dan"
 *     (untuk "English, and Indonesian"); `(?:...)` = kelompok tanpa menangkap (non-capturing group), `?` = opsional.
 * (b) `\s+(?:and|dan|or|atau|serta|plus)\s+` = spasi, kata penghubung, spasi.
 */
const LANG_SEP = '(?:\\s*[,&/]\\s*(?:(?:and|dan)\\s+)?|\\s+(?:and|dan|or|atau|serta|plus)\\s+)'
/**
 * Pecahan regex untuk DAFTAR bahasa: satu nama bahasa, lalu nol atau lebih pasangan (pemisah + nama bahasa).
 * `(?:ALT)(?![\p{L}])` = nama bahasa yang tidak langsung diikuti huruf (lookahead negatif `(?!...)`), sehingga "thai" tidak
 * cocok pada "thailand". Tanda `*` di akhir = nol atau lebih pengulangan. Template literal (backtick) dengan `${...}`
 * menyisipkan pecahan lain.
 * Contoh yang cocok: "English", "English and Indonesian", "English, Indonesian & Mandarin".
 */
const LANG_LIST = `(?:${LANG_ALT})(?![\\p{L}])(?:${LANG_SEP}(?:${LANG_ALT})(?![\\p{L}]))*`

/**
 * Pecahan regex: kata penanda kemahiran tingkat penutur asli. `(?:-level)?` = akhiran "-level" opsional. `[- ]` = satu karakter
 * tanda hubung atau spasi ("mother tongue" atau "mother-tongue"). Backslash ganda karena string JavaScript.
 */
const NATIVE_SRC = 'near-native|native(?:-level)?|natively|mother[- ]tongue|bilingual|penutur\\s+asli|bahasa\\s+ibu|dwibahasa'
/**
 * Pecahan regex: penanda kemahiran tingkat kerja/menengah ("working proficiency", "conversational", "menengah", dan sejenisnya).
 * `cukup\s+(?:lancar|mahir|fasih)` = "cukup" diikuti salah satu dari tiga kata (Indonesia: cukup lancar/mahir/fasih).
 */
const WORKING_SRC =
  'professional\\s+working\\s+proficiency|working\\s+proficiency|working\\s+knowledge|limited\\s+working|intermediate|conversational|comfortable\\s+working|cukup\\s+(?:lancar|mahir|fasih)|menengah'
/**
 * Pecahan regex: penanda kemahiran tinggi ("fluent", "fluently", "proficient", "advanced", "mahir", "fasih", "lancar", ...).
 * Bagian `(?<!basic\s|limited\s|elementary\s|beginner\s|minimal\s|working\s)proficiency` = kata "proficiency" HANYA bila tidak
 * didahului kata-kata itu (lookbehind negatif `(?<!...)`), karena "basic proficiency" bukan klaim tingkat tinggi.
 * `fluent(?:ly)?` = "fluent" atau "fluently". `full\s+professional` dan seterusnya adalah frasa tetap.
 */
const FLUENT_SRC =
  'fluent(?:ly)?|fluency|proficient(?:ly)?|(?<!basic\\s|limited\\s|elementary\\s|beginner\\s|minimal\\s|working\\s)proficiency|advanced|excellent\\s+command|strong\\s+command|full\\s+professional|professional[- ]level|business[- ]level|mahir|fasih|lancar'
/**
 * Gabungan ketiga pecahan penanda klaim. Urutannya penting: WORKING dicoba lebih dulu daripada FLUENT supaya "professional
 * working proficiency" tidak terpotong oleh "proficiency" dari FLUENT_SRC.
 */
const CLAIM_SRC = `${WORKING_SRC}|${NATIVE_SRC}|${FLUENT_SRC}`

/**
 * Tiga regex pengklasifikasi (tidak dipakai mencari di teks, tetapi mencocokkan SELURUH frasa klaim):
 * - NATIVE_RE: `^(?:NATIVE_SRC)$` (`^`/`$` = awal/akhir string), flag `i` = tidak peka huruf besar-kecil, `u` = Unicode.
 * - WORKING_RE: sama untuk frasa tingkat kerja.
 * - ID_CLAIM_RE (baris di bawah): `^(?:mahir|fasih|lancar|penutur|dwibahasa|bahasa|cukup|menengah)` = frasa klaim diawali
 *   kata Indonesia; dipakai untuk memutuskan apakah teks yang ditulis ulang berbahasa Indonesia.
 */
const NATIVE_RE = new RegExp(`^(?:${NATIVE_SRC})$`, 'iu')
const WORKING_RE = new RegExp(`^(?:${WORKING_SRC})$`, 'iu')
const ID_CLAIM_RE = /^(?:mahir|fasih|lancar|penutur|dwibahasa|bahasa|cukup|menengah)/i

/**
 * Tiga kelas klaim: 'native' (penutur asli), 'fluent' (fasih), 'working' (kerja/menengah).
 */
type ClaimClass = 'native' | 'fluent' | 'working'
/**
 * Menentukan kelas klaim dari frasanya. Ternary bersarang: cocok NATIVE_RE -> 'native'; kalau tidak, cocok WORKING_RE ->
 * 'working'; kalau tidak keduanya -> 'fluent' (anggap sisanya klaim fasih).
 */
const claimClass = (claim: string): ClaimClass => (NATIVE_RE.test(claim.trim()) ? 'native' : WORKING_RE.test(claim.trim()) ? 'working' : 'fluent')
/**
 * Tingkat bahasa minimum (skala 1-5) yang membenarkan klaim tiap kelas: penutur asli 5, fasih 4, kerja 3.
 * `Record<ClaimClass, number>` = objek dengan tepat tiga kunci itu, nilainya angka.
 * Kalau diubah: menurunkan `fluent` menjadi 3 membuat "fluent" untuk bahasa tingkat 3 lolos tanpa ditandai.
 */
/** Tingkat paling rendah (dari 5) yang membenarkan klaim kelas itu. */
const REQUIRED_LEVEL: Record<ClaimClass, number> = { native: 5, fluent: 4, working: 3 }

// LANG_AFTER_RE: mencari bentuk "<klaim> [kata sela] <daftar bahasa>", flag `g` (semua kecocokan), `i`, `u`.
// Pola (dibangun dari template string; kelompok bernomor menurut tanda kurung buka):
// - `(?<![\p{L}-])` : sebelum klaim bukan huruf dan bukan tanda hubung (hindari memotong di tengah kata seperti "non-fluent").
// - `(CLAIM_SRC)` kelompok 1 : kata/frasa klaim, lalu `(?![\p{L}])` tidak langsung diikuti huruf.
// - `((?:\s+[\p{L}'’-]+){0,3}?)` kelompok 2 : kata sela 0 sampai 3 kata (`{0,3}?` = batas 0..3, lazy artinya
//   sesedikit mungkin), mis. "in", "berbahasa", "level in".
// - `\s+(LANG_LIST)` kelompok 3 : spasi lalu daftar bahasa.
// Contoh: "fluent in English and Indonesian" (kelompok 1 "fluent", 2 "in", 3 "English and Indonesian").
// Klaim sesudah kata sifat pada "fluent in ...": "fluent in English and Indonesian", "fasih berbahasa Inggris dan Indonesia".
const LANG_AFTER_RE = new RegExp(`(?<![\\p{L}-])(${CLAIM_SRC})(?![\\p{L}])((?:\\s+[\\p{L}'’-]+){0,3}?)\\s+(${LANG_LIST})`, 'giu')
// BEFORE_FILL (baris berikut): pecahan regex untuk kata sela antara bahasa dan klaim: nol atau lebih (`*`) kata dari daftar
// (is, are, was, my, saya, adalah, sangat, very, also, ...). Memungkinkan "English and Indonesian are my native languages".
// Klaim sesudah bahasa: "English fluently", "English and Indonesian are my native languages".
const BEFORE_FILL = '(?:\\s+(?:is|are|was|were|am|be|my|our|saya|adalah|sangat|very|really|also|both|quite|extremely|sudah|yang|which|that))*'
// LANG_BEFORE_RE: bentuk "<daftar bahasa> [kata sela] <klaim>", misalnya "English fluently" atau
// "English and Indonesian are my native ...". Kelompok 1 = daftar bahasa, kelompok 2 = klaim. `(?<![\p{L}])` memastikan
// daftar bahasa tidak diawali huruf.
const LANG_BEFORE_RE = new RegExp(`(?<![\\p{L}])(${LANG_LIST})${BEFORE_FILL}\\s+(${CLAIM_SRC})(?![\\p{L}])`, 'giu')
// LANG_ITEM_RE: mencari SETIAP nama bahasa tunggal di dalam sebuah daftar (dipakai `surfacesOf` untuk memecah daftar jadi
// nama-nama). Flag `g` wajib karena dipakai dengan `matchAll`.
const LANG_ITEM_RE = new RegExp(`(?<![\\p{L}])(${LANG_ALT})(?![\\p{L}])`, 'giu')
// NEGATION_RE: pola untuk mengenali kalimat yang BUKAN klaim ("not fluent", "learning to be fluent", "belum fasih").
// - `(?:\b(?:not|never|no|...|goal)\b|n['’]t\b)` : salah satu kata negasi/aspirasi utuh (`\b` = batas kata), ATAU akhiran
//   "n't" (apostrof lurus `'` atau melengkung `’`), mis. "isn't".
// - `[^.!?;]*$` : diikuti karakter apa pun KECUALI akhir kalimat (. ! ? ;), sampai akhir string (`$`).
// Pola ini diuji pada 40 karakter sebelum klaim: bila ada kata negasi di klausa yang sama (sesudah tanda baca terakhir),
// klaim itu diabaikan. Contoh: "I am learning to be fluent in English" tidak dihitung klaim.
// Kata yang menandakan kalimat bukan klaim ("not fluent", "learning to be fluent", "belum fasih").
const NEGATION_RE = /(?:\b(?:not|never|no|without|yet|belum|tidak|bukan|kurang|learning|improving|improve|developing|aiming|aspire|toward|towards|become|becoming|reach|reaching|ingin|belajar|sedang|target|hope|hoping|goal)\b|n['’]t\b)[^.!?;]*$/i
// NOT_A_SKILL_FILLER: kata sela yang menandakan frasa bukan klaim kemahiran ("fluent degree in English", "advanced English
// course"). Bila salah satu kata sela cocok, kecocokan dibuang. `Set` dipakai karena pengecekan `.has()` cepat.
// "fluent degree in English", "advanced English course": bukan klaim kemahiran.
const NOT_A_SKILL_FILLER = new Set(['degree', 'course', 'courses', 'study', 'studies', 'literature', 'class', 'classes', 'certificate', 'certification', 'major', 'minor', 'training', 'test', 'exam', 'score', 'program'])

/**
 * Mengubah nama bahasa apa pun menjadi kunci baku.
 * Parameter: `name` (unknown, bisa apa saja). Nilai kembali: kunci baku ("english"), atau nama ternormalisasi apa adanya bila
 * tidak dikenal.
 * Langkah kerja:
 * 1. `String(name ?? '')`: nilai null menjadi string kosong.
 * 2. `.replace(/\(.*$/, '')` membuang dari tanda kurung buka sampai akhir (`\(` kurung literal, `.*` apa saja, `$` akhir).
 *    Contoh: "English (TOEFL 600)" menjadi "English ".
 * 3. `norm(...)` merapikan, lalu cari di ALIAS_TO_KEY; bila tidak ketemu coba tanpa awalan "bahasa "; bila tetap tidak ketemu
 *    pakai teks ternormalisasi itu sendiri (operator `??` beruntun).
 */
export function languageKeyOf(name: unknown): string {
  const bare = norm(String(name ?? '').replace(/\(.*$/, ''))
  return ALIAS_TO_KEY.get(bare) ?? ALIAS_TO_KEY.get(bare.replace(/^bahasa /, '')) ?? bare
}

/**
 * languageFactsFromRows: membaca baris `user_skills` dan membangun daftar bahasa. Parameter `rows` bertipe unknown (belum tentu array).
 * Langkah kerja:
 * 1. Bukan array -> larik kosong.
 * 2. Tiap baris diperiksa; baris tanpa nama dilewati.
 * 3. Baris diterima bila kategorinya memuat "lang" atau "bahasa" (regex `/lang|bahasa/i`), ATAU namanya dikenal di kamus.
 * 4. Tingkat: `Number(proficiency_level)`; bila angka sah >= 1 dibulatkan lalu dibatasi maksimum 5, kalau tidak dianggap 3.
 * 5. Satu bahasa muncul dua kali? Ambil tingkat tertinggi (Map per kunci).
 * Nilai kembali: array LanguageFact (kosong bila tidak ada).
 */
/** Bahasa dari baris `user_skills` (kategori `language`, atau nama bahasa yang dikenal). Tingkat kosong dianggap 3. */
export function languageFactsFromRows(rows: unknown): LanguageFact[] {
  if (!Array.isArray(rows)) return []
  const byKey = new Map<string, LanguageFact>()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    if (!name) continue
    const key = languageKeyOf(name)
    const known = ALIAS_TO_KEY.has(key)
    const category = typeof r.category === 'string' ? r.category : ''
    if (!/lang|bahasa/i.test(category) && !known) continue
    const n = Number(r.proficiency_level)
    const level = Number.isFinite(n) && n >= 1 ? Math.min(5, Math.round(n)) : 3
    const prev = byKey.get(key)
    if (!prev || level > prev.level) byKey.set(key, { name, key, level })
  }
  return [...byKey.values()]
}

/**
 * Label Inggris tiap tingkat untuk prompt model. `Record<number, string>` = objek kunci angka, nilai teks.
 */
const LEVEL_LABEL_EN: Record<number, string> = {
  5: 'native or fluent',
  4: 'fluent, professional proficiency',
  3: 'working proficiency (intermediate)',
  2: 'basic',
  1: 'basic (beginner)',
}

/**
 * languagePromptLines mengembalikan baris yang ditempel ke prompt AI: judul skala 1-5 lalu satu baris per bahasa, misalnya
 * "- English: 3 (working proficiency (intermediate))". Bahasa tanpa label memakai label tingkat 3. Larik kosong bila tidak ada bahasa.
 * Spread `...langs.map(...)` menyisipkan hasil map ke array di sekitarnya.
 */
/** Baris prompt: daftar bahasa dengan tingkatnya. Kosong bila profil tidak punya bahasa. */
export function languagePromptLines(langs: LanguageFact[] | null | undefined): string[] {
  if (!langs || langs.length === 0) return []
  return [
    'Languages and proficiency (scale 1-5: 5 = native or fluent, 4 = fluent or professional, 3 = working or intermediate, 1-2 = basic):',
    ...langs.map((l) => `- ${l.name}: ${l.level} (${LEVEL_LABEL_EN[l.level] ?? 'working proficiency (intermediate)'})`),
  ]
}

/**
 * Satu klaim bahasa yang ditemukan di teks: posisi `start`/`end` (indeks karakter), frasa klaim, kelasnya, nama-nama bahasa
 * seperti tertulis (`surfaces`), bentuknya ('after' = klaim lalu bahasa, 'before' = bahasa lalu klaim), dan kata sela.
 */
interface LangMatch {
  start: number
  end: number
  claim: string
  cls: ClaimClass
  /** Nama bahasa seperti tertulis di teks. */
  surfaces: string[]
  form: 'after' | 'before'
  filler: string
}

/**
 * Menemukan semua klaim kemahiran bahasa di sebuah kalimat.
 * Parameter: `text`. Nilai kembali: array LangMatch terurut menurut posisi.
 * Langkah kerja:
 * 1. Bentuk "after" (`LANG_AFTER_RE`): untuk tiap kecocokan, lewati bila ada kata negasi dalam 40 karakter sebelumnya
 *    (`NEGATION_RE`) atau kata sela termasuk NOT_A_SKILL_FILLER.
 * 2. Bentuk "before" (`LANG_BEFORE_RE`): sama, ditambah lewati bila tumpang tindih dengan kecocokan "after" yang sudah ada
 *    (`start < o.end && end > o.start` = dua rentang saling memotong).
 * 3. Urutkan menurut `start`.
 * Kasus tepi: `m.index ?? 0` karena tipe `index` bisa undefined. `Math.max(0, start - 40)` agar indeks tidak negatif.
 */
function langMatches(text: string): LangMatch[] {
  const out: LangMatch[] = []
  // Memecah daftar bahasa menjadi nama-nama tunggal: `[...list.matchAll(LANG_ITEM_RE)]` (spread mengubah iterator hasil
  // matchAll menjadi array) lalu ambil kelompok 1 tiap kecocokan.
  const surfacesOf = (list: string): string[] => [...list.matchAll(LANG_ITEM_RE)].map((m) => m[1])
  for (const m of text.matchAll(LANG_AFTER_RE)) {
    const start = m.index ?? 0
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    const filler = (m[2] ?? '').trim()
    if (filler.split(/\s+/).some((w) => NOT_A_SKILL_FILLER.has(w.toLowerCase()))) continue
    out.push({ start, end: start + m[0].length, claim: m[1], cls: claimClass(m[1]), surfaces: surfacesOf(m[3]), form: 'after', filler })
  }
  for (const m of text.matchAll(LANG_BEFORE_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (out.some((o) => start < o.end && end > o.start)) continue
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    out.push({ start, end, claim: m[2], cls: claimClass(m[2]), surfaces: surfacesOf(m[1]), form: 'before', filler: '' })
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * Tingkat bahasa pengguna untuk nama bahasa `surface`, atau null bila bahasa itu tidak ada di profil.
 */
function levelOf(langs: LanguageFact[], surface: string): number | null {
  const key = languageKeyOf(surface)
  const f = langs.find((l) => l.key === key)
  return f ? f.level : null
}

/**
 * Memeriksa klaim bahasa di satu kalimat terhadap profil.
 * Parameter: `sentence`, `langs` (daftar bahasa profil). Nilai kembali: daftar pelanggaran.
 * Langkah kerja: untuk tiap klaim dan tiap bahasa dalam klaim itu: (1) cari tingkat profil; (2) hitung tingkat minimum yang
 * dibutuhkan kelasnya (`REQUIRED_LEVEL`); (3) lewati bila klaim "working" untuk bahasa yang tidak terdaftar; (4) lewati bila
 * tingkat profil cukup; (5) selain itu catat pelanggaran dengan kode `language:<kunci>:<kelas>`.
 * Kasus tepi: bahasa yang tidak terdaftar dengan klaim "fluent"/"native" TETAP dilanggar (tidak ada dasar).
 * Kalau diubah: bila baris `level === null && working` dibuang, kalimat netral "comfortable working in English" ikut ditandai.
 */
function languageViolations(sentence: string, langs: LanguageFact[]): ClaimGuardViolation[] {
  const out: ClaimGuardViolation[] = []
  for (const m of langMatches(sentence)) {
    for (const surface of m.surfaces) {
      const key = languageKeyOf(surface)
      const level = levelOf(langs, surface)
      const need = REQUIRED_LEVEL[m.cls]
      // Aturan ini mencegah kalimat netral ditandai keliru; klaim "working" untuk bahasa yang tidak ada di profil dibiarkan.
      // Klaim "working" untuk bahasa yang tidak terdaftar tidak ditandai (kalimat netral seperti "comfortable working in English").
      if (level === null && m.cls === 'working') continue
      if (level !== null && level >= need) continue
      out.push({
        kind: 'language_level',
        sentence,
        claim: sentence.slice(m.start, m.end).trim(),
        code: `language:${key}:${m.cls}`,
        message:
          level === null
            ? `Kemahiran bahasa "${m.claim} ${surface}" tidak punya dasar: ${surface} tidak ada di daftar bahasa profilmu.`
            : `Kemahiran bahasa "${m.claim}" untuk ${surface} melebihi profilmu (tingkat ${level} dari 5).`,
      })
    }
  }
  return out
}

/**
 * Regex yang dipakai pada ~30 karakter SEBELUM klaim: apakah klaim itu berbentuk "<kata kerja bantu> fluent in ...".
 * Pola `/(?:(?:\b(?:am|are|is|be|being|was|were|saya|adalah)|['’](?:m|re))\s+(?:(?:also|both|quite|very|highly|extremely|really|sangat|juga|cukup)\s+)*|(?:^|[.!?]\s+|\n\s*))$/i`:
 * - Pilihan A: kata kerja "to be" (am/are/is/... saya/adalah) ATAU kontraksi 'm / 're, lalu spasi, lalu nol atau lebih
 *   kata keterangan (also, very, sangat, ...) masing-masing diikuti spasi.
 * - Pilihan B (`|`): awal string (`^`), atau sesudah tanda akhir kalimat + spasi, atau sesudah baris baru, yaitu klaim
 *   membuka kalimat tanpa kata kerja bantu ("Fluent in English.").
 * - `$` di akhir: semua itu harus tepat berada di ujung potongan teks (persis sebelum klaim).
 * Tujuannya: hanya menulis ulang bentuk "I am fluent in ..." yang sederhana.
 */
const COPULA_BEFORE = /(?:(?:\b(?:am|are|is|be|being|was|were|saya|adalah)|['’](?:m|re))\s+(?:(?:also|both|quite|very|highly|extremely|really|sangat|juga|cukup)\s+)*|(?:^|[.!?]\s+|\n\s*))$/i
/**
 * Kata sela yang diizinkan untuk penulisan ulang otomatis ("fluent IN English"). Kata sela lain (mis. "level in") dibiarkan
 * dan akhirnya ditolak lewat violations.
 */
const REWRITE_FILLER = new Set(['', 'in', 'of', 'at', 'with', 'dalam', 'berbahasa', 'bahasa', 'secara'])
/**
 * Regex pada ~20 karakter SESUDAH klaim: `^\s*(?:speaker|speakers|speaking|language|...|skills?|penutur|kemampuan)\b`. Bila cocok
 * ("fluent English speaker", "fluent in English skills") frasa bukan bentuk sederhana, jadi tidak ditulis ulang. `skills?` =
 * "skill" atau "skills".
 */
const NOUN_AFTER = /^\s*(?:speaker|speakers|speaking|language|languages|communicator|communication|writer|writing|skills?|penutur|kemampuan)\b/i

/**
 * Frasa pengganti menurut tingkat bahasa (dan bahasa teks). Inggris: >=4 "fluent in", 3 "comfortable working in", selain itu
 * "familiar with basic". Indonesia: >=4 "fasih berbahasa", 3 "nyaman bekerja dalam bahasa", selain itu "memahami dasar bahasa".
 */
function rewritePhrase(level: number, idText: boolean): string {
  if (idText) return level >= 4 ? 'fasih berbahasa' : level === 3 ? 'nyaman bekerja dalam bahasa' : 'memahami dasar bahasa'
  return level >= 4 ? 'fluent in' : level === 3 ? 'comfortable working in' : 'familiar with basic'
}

/**
 * Menggabungkan nama bahasa: 0-1 item apa adanya; lebih dari satu: semua kecuali yang terakhir dipisah koma lalu "and"/"dan"
 * dan item terakhir. Contoh ["A","B","C"] menjadi "A, B and C". `items[0] ?? ''` = string kosong bila tidak ada item.
 */
const joinList = (items: string[], idText: boolean): string =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${idText ? 'dan' : 'and'} ${items[items.length - 1]}`

/**
 * Menulis ulang klaim kemahiran bahasa yang berlebihan.
 *
 * Parameter: `text` = teks AI; `langs` = bahasa profil (null/tidak ada = tidak berbuat apa-apa).
 * Nilai kembali: `{ text, changed }` (teks baru dan apakah ada yang diubah).
 * Langkah kerja:
 * 1. Ambil klaim bentuk 'after' lalu BALIK urutannya (`.reverse()`), supaya penggantian dari belakang tidak menggeser
 *    posisi klaim di depan.
 * 2. Untuk tiap klaim: lewati bila ada bahasa yang tidak terdaftar, bila tidak ada bahasa yang tingkatnya di bawah kebutuhan
 *    (tidak ada yang berlebihan), bila kata sela di luar REWRITE_FILLER, bila bentuknya bukan "<kopula> klaim"
 *    (`COPULA_BEFORE`), atau bila diikuti kata benda (`NOUN_AFTER`).
 * 3. Kelompokkan bahasa menurut frasa pengganti (`rewritePhrase`), urutkan kelompok dari tingkat tertinggi, gabungkan jadi satu klausa.
 * 4. Huruf pertama klausa dikapitalkan bila klaim ada di awal kalimat.
 * 5. Ganti rentang `[m.start, m.end)` pada teks dengan klausa baru.
 * Efek samping: tidak ada (mengembalikan string baru). Tidak menyentuh DB atau AI.
 * Kalau diubah: tanpa `.reverse()`, penggantian pertama menggeser posisi sisanya sehingga teks rusak pada teks dengan beberapa klaim.
 */
/**
 * Tulis ulang klaim kemahiran yang melebihi profil, hanya untuk bentuk sederhana "<kopula> fluent in X and Y" ("I am fluent
 * in English and Indonesian" menjadi "I am fluent in Indonesian and comfortable working in English"). Bentuk lain, atau bahasa
 * yang tidak terdaftar, dibiarkan: pemanggil menolaknya lewat `findClaimGuardViolations`.
 */
export function rewriteLanguageOverclaims(text: string, langs: LanguageFact[] | null | undefined): { text: string; changed: boolean } {
  if (!langs || !text) return { text, changed: false }
  let out = text
  let changed = false
  const matches = langMatches(text).filter((m) => m.form === 'after').reverse()
  for (const m of matches) {
    // `levels` = tingkat profil untuk tiap bahasa dalam klaim (null bila tidak terdaftar). Lima pemeriksaan berikut menentukan
    // apakah klaim aman ditulis ulang; satu saja gagal, klaim dilewati (`continue`).
    const levels = m.surfaces.map((s) => levelOf(langs, s))
    // Bahasa yang tidak ada di profil: tidak ditulis ulang (tidak ada dasar tingkatnya), biarkan ditolak oleh pemeriksa.
    if (levels.some((l) => l === null)) continue
    // Hanya bila ada bahasa yang tingkatnya di bawah kebutuhan kelas klaim. `(l as number)` = penegasan tipe: null sudah
    // disingkirkan di baris sebelumnya.
    if (!levels.some((l) => (l as number) < REQUIRED_LEVEL[m.cls])) continue
    // Kata sela harus yang sederhana (in, of, dalam, ...).
    if (!REWRITE_FILLER.has(m.filler.toLowerCase())) continue
    // Harus berbentuk "<am/is/are> klaim" atau di awal kalimat.
    if (!COPULA_BEFORE.test(text.slice(Math.max(0, m.start - 30), m.start))) continue
    // Lewati bila diikuti kata benda seperti "speaker" atau "skills".
    if (NOUN_AFTER.test(text.slice(m.end, m.end + 20))) continue
    const idText = ID_CLAIM_RE.test(m.claim)
    // Kelompok per frasa, yang tingkatnya paling tinggi lebih dulu.
    // `Map` frasa pengganti -> `{ names, top }` (daftar nama bahasa dan tingkat tertinggi dalam kelompok itu).
    const groups = new Map<string, { names: string[]; top: number }>()
    // `forEach((surface, i) => ...)`: `i` indeks sejajar dengan `levels`. `name`: pada teks Indonesia, awalan "bahasa " dibuang
    // (`replace(/^bahasa\s+/i, '')`: `^` awal, `\s+` spasi, flag `i`). `groups.get(phrase) ?? { names: [], top: 0 }`: ambil
    // kelompok yang ada atau buat baru. `Math.max` menjaga tingkat tertinggi.
    m.surfaces.forEach((surface, i) => {
      const level = levels[i] as number
      const phrase = rewritePhrase(level, idText)
      const name = idText ? surface.replace(/^bahasa\s+/i, '') : surface
      const g = groups.get(phrase) ?? { names: [], top: 0 }
      groups.set(phrase, { names: [...g.names, name], top: Math.max(g.top, level) })
    })
    // Susun klausa: `[...groups]` (Map menjadi array pasangan), urut menurut `top` menurun, tiap kelompok menjadi
    // "<frasa> <nama-nama>", lalu digabung dengan `joinList`. Contoh hasil: "fluent in Indonesian and comfortable working in English".
    let clause = joinList(
      [...groups].sort((a, b) => b[1].top - a[1].top).map(([phrase, g]) => `${phrase} ${joinList(g.names, idText)}`),
      idText
    )
    // Kapitalisasi: regex `/(?:^|[.!?]\s+|\n\s*)$/` diuji pada 6 karakter sebelum klaim: benar bila klaim diawali awal string,
    // tanda akhir kalimat + spasi, atau baris baru. `charAt(0).toUpperCase() + clause.slice(1)` = huruf pertama besar.
    // Awal kalimat: huruf pertama kapital.
    if (/(?:^|[.!?]\s+|\n\s*)$/.test(text.slice(Math.max(0, m.start - 6), m.start)) || m.start === 0) clause = clause.charAt(0).toUpperCase() + clause.slice(1)
    // Penggantian: potongan sebelum klaim + klausa baru + potongan sesudah klaim. Dikerjakan pada `out` (hasil sementara), tetapi
    // posisi memakai indeks dari `text` asli; aman karena klaim diproses dari belakang ke depan.
    out = `${out.slice(0, m.start)}${clause}${out.slice(m.end)}`
    changed = true
  }
  return { text: out, changed }
}

// ───────────────────────────────────────────────────────────── 2. tahun penghargaan dan publikasi

/**
 * Regex tahun: `\b(?:19|20)\d{2}\b` = batas kata, "19" atau "20", dua digit lagi (`\d{2}`), batas kata. Cocok 1900 sampai 2099.
 * Flag `g` = semua kemunculan (dipakai dengan `match`/`matchAll`).
 */
const YEAR_RE = /\b(?:19|20)\d{2}\b/g

/**
 * Menentukan tahun yang benar untuk satu penghargaan/publikasi.
 *
 * Parameter: `row` = baris `achievements` (judul, penyelenggara, deskripsi, tanggal; semua bertipe unknown).
 * Nilai kembali: string tahun 4 digit, atau '' bila tidak ada.
 * Langkah kerja (urutan prioritas):
 * 1. Satu tahun unik di judul ("Hackathon 2026") dipakai langsung.
 * 2. Tahun di deskripsi yang tepat di samping nama penyelenggara ("ICIC-APTIKOM 2026 (8 to 9 Oct 2026)").
 * 3. Tahun dari awal `achievement_date`.
 * Kenapa begini: tanggal isian 1 Januari sering hanya tahun tebakan, sedangkan deskripsi memuat tahun acara sebenarnya.
 * Kalau diubah: bila urutan dibalik, penghargaan dengan tanggal isian salah (2025-01-01) kembali ditulis dengan tahun salah di surat.
 */
/**
 * Tahun yang dipakai untuk satu penghargaan atau publikasi. Urutan: satu tahun di judul ("Hackathon 2026"), tahun di
 * deskripsi tepat di samping nama penyelenggara ("ICIC-APTIKOM 2026 (8 to 9 Oct 2026)"), lalu tahun `achievement_date`.
 * Tanggal isian 1 Januari sering hanya tahun tebakan, sedangkan deskripsi memuat tahun acara yang sebenarnya (BL-025).
 */
export function canonicalAchievementYear(row: { title?: unknown; issuer?: unknown; description?: unknown; achievement_date?: unknown }): string {
  // `/^(\d{4})/.exec(...)?.[1] ?? ''`: regex `^(\d{4})` = empat digit di awal tanggal (kelompok 1); `exec` mengembalikan hasil
  // atau null, `?.[1]` = ambil kelompok 1 dengan aman, `?? ''` = string kosong bila tidak ada.
  const dateYear = /^(\d{4})/.exec(typeof row.achievement_date === 'string' ? row.achievement_date : '')?.[1] ?? ''
  // `String(...).match(YEAR_RE) ?? []`: semua tahun di judul (null bila tidak ada, jadi `?? []`); `new Set` membuang duplikat;
  // spread mengubahnya jadi array. Bila tepat satu tahun unik, itulah tahunnya (baris berikutnya).
  const titleYears = [...new Set(String(row.title ?? '').match(YEAR_RE) ?? [])]
  if (titleYears.length === 1) return titleYears[0]
  const issuer = typeof row.issuer === 'string' ? row.issuer.trim() : ''
  const description = typeof row.description === 'string' ? row.description : ''
  if (issuer.length >= 3 && description) {
    // Regex dinamis, flag `i`: `ISSUER\s*[\s,(:-]\s*((?:19|20)\d{2})\b`. ISSUER = nama penyelenggara yang sudah di-escape;
    // `\s*` spasi opsional; `[\s,(:-]` = satu karakter pemisah dari spasi, koma, kurung buka, titik dua, atau tanda hubung
    // (`-` di ujung kelas = literal); lalu `((?:19|20)\d{2})` = tahun (kelompok 1); `\b` batas kata. Contoh: "ICIC-APTIKOM 2026" -> 2026.
    const m = new RegExp(`${esc(issuer)}\\s*[\\s,(:-]\\s*((?:19|20)\\d{2})\\b`, 'i').exec(description)
    if (m) return m[1]
  }
  return dateYear
}

/**
 * Menyalin baris penghargaan dengan `achievement_date` yang tahunnya dikoreksi.
 * Generics `<T>`: tipe masukan dipertahankan di keluaran (untuk array baris apa pun).
 * Langkah kerja: bukan array -> kembalikan apa adanya; untuk tiap baris objek, hitung tahun benar (`canonicalAchievementYear`);
 * bila kosong atau tanggal sudah diawali tahun itu, baris dikembalikan tanpa diubah; selain itu salin baris dan ganti 4 digit
 * pertama tanggal dengan tahun benar, pertahankan sisanya (`date.slice(4)`), atau pakai "-01-01" bila tanggal tidak lengkap.
 * `as unknown as T`: cast ganda karena TypeScript tidak bisa membuktikan hasil `map` bertipe T.
 * Efek samping: tidak mengubah baris asli.
 */
/**
 * Salinan baris penghargaan dengan `achievement_date` yang tahunnya sudah dikoreksi, untuk `buildAchievementLines`
 * (profile-context.ts mengambil tahun dari awal tanggal). Baris berbentuk teks dan baris yang tahunnya sudah benar
 * dikembalikan apa adanya.
 */
export function withCanonicalAchievementYears<T>(rows: T): T {
  if (!Array.isArray(rows)) return rows
  return rows.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw
    const r = raw as Record<string, unknown>
    const year = canonicalAchievementYear(r)
    const date = typeof r.achievement_date === 'string' ? r.achievement_date : ''
    if (!year || date.startsWith(year)) return raw
    // Spread `...r` menyalin semua kolom lalu `achievement_date` ditimpa dengan nilai baru.
    return { ...r, achievement_date: `${year}${date.length > 4 ? date.slice(4) : '-01-01'}` }
  }) as unknown as T
}

/**
 * Membuat daftar `AchievementYearFact` dari baris `achievements`. Langkah: lewati baris tanpa judul atau tanpa tahun; kunci
 * (frasa pengenal) dibuat dari: penyelenggara ternormalisasi bila minimal 4 karakter, dan judul tanpa tahun bila minimal 2 kata
 * dan 10 karakter. Penyelenggara/judul yang terlalu pendek tidak dipakai agar tidak cocok ke kata umum. Baris tanpa satu kunci pun dibuang.
 */
/** Fakta tahun per penghargaan, untuk `findClaimGuardViolations`. Penyelenggara yang pendek (kurang dari 4 huruf) tidak jadi kunci. */
export function achievementYearFacts(rows: unknown): AchievementYearFact[] {
  if (!Array.isArray(rows)) return []
  const out: AchievementYearFact[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const title = typeof r.title === 'string' ? r.title.trim() : ''
    if (!title) continue
    const year = canonicalAchievementYear(r)
    if (!year) continue
    const keys = new Set<string>()
    // Kunci 1: penyelenggara ternormalisasi (`norm`), contoh "icic aptikom".
    const issuer = norm(String(r.issuer ?? ''))
    if (issuer.length >= 4) keys.add(issuer)
    // Kunci 2: judul tanpa tahun (`replace(YEAR_RE, ' ')`) lalu dinormalkan; dipakai bila punya >= 2 kata dan >= 10 karakter.
    const bareTitle = norm(title.replace(YEAR_RE, ' '))
    if (bareTitle.split(' ').length >= 2 && bareTitle.length >= 10) keys.add(bareTitle)
    if (keys.size > 0) out.push({ title, year, keys: [...keys] })
  }
  return out
}

/**
 * Satu temuan kunci penghargaan di dalam kalimat ternormalisasi: faktanya dan posisi `start`/`end`.
 */
interface KeyHit { fact: AchievementYearFact; start: number; end: number }

/**
 * Memeriksa apakah tahun yang disebut dekat nama sebuah penghargaan cocok dengan tahun yang benar.
 *
 * Parameter: `sentence`; `facts` = daftar AchievementYearFact. Nilai kembali: daftar pelanggaran (kode `achievement_year:<kunci>:<tahun>`).
 * Langkah kerja:
 * 1. Ratakan kalimat (`flat`): NFKC, huruf kecil, tiap karakter non huruf/angka diganti SATU spasi, dikelilingi spasi,
 *    jadi "ICIC-APTIKOM" dan "icic aptikom" sama dan posisi karakter terjaga.
 * 2. Cari semua kunci penghargaan sebagai "token utuh" dengan regex (tidak didahului/diikuti huruf atau angka), kumpulkan `hits`.
 * 3. Buang kunci yang berada DI DALAM kunci lain yang lebih panjang pada posisi yang sama ("aptikom" di dalam "icic aptikom").
 * 4. Untuk tiap tahun di kalimat, cari kunci terdekat: kunci SEBELUM tahun maksimal 30 karakter, atau kunci SESUDAH tahun
 *    maksimal 12 karakter (diberi jarak tambahan 1000 supaya pilihan "kunci sebelum tahun" selalu menang).
 * 5. Bila ada kunci lain di antara kunci itu dan tahunnya, tahun dianggap milik kunci yang lebih dekat.
 * 6. Ambil kunci terdekat; bila tahunnya sama dengan tahun benar salah satu fakta kelompok itu, tidak ada pelanggaran;
 *    selain itu catat pelanggaran (satu per kode, supaya tidak dobel).
 * Kalau diubah: memperbesar jarak 30 membuat tahun yang tidak terkait ikut dikaitkan ke penghargaan; mengecilkannya
 * membuat "ICIC-APTIKOM Conference, 2025" lolos karena kuncinya terlalu jauh dari tahun.
 */
function achievementViolations(sentence: string, facts: AchievementYearFact[]): ClaimGuardViolation[] {
  // Regex `/[^\p{L}\p{N}]/gu` di sini TANPA `+`: setiap karakter non huruf/angka jadi satu spasi (bukan deretan jadi satu spasi),
  // sehingga panjang string kurang lebih tetap dan posisi indeks bisa dipakai membandingkan kunci dan tahun.
  // Teks dinormalkan dengan posisi: tanda baca menjadi spasi, jadi "ICIC-APTIKOM" dan "icic aptikom" sama.
  const flat = ` ${sentence.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ')} `
  const hits: KeyHit[] = []
  for (const fact of facts) {
    for (const key of fact.keys) {
      // Regex dinamis per kunci: `(?<![\p{L}\p{N}])KUNCI(?![\p{L}\p{N}])` flag `g` dan `u`; spasi di dalam kunci menjadi `\s+`.
      // Lookbehind/lookahead negatif memastikan kunci adalah token utuh, bukan bagian dari kata lain.
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(key).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'gu')
      for (const m of flat.matchAll(re)) hits.push({ fact, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
    }
  }
  if (hits.length === 0) return []
  // `specific`: pertahankan hanya temuan yang tidak sepenuhnya tercakup dalam temuan lain yang lebih panjang.
  // Kunci yang ada di dalam kunci lain pada posisi yang sama kalah ("aptikom" di dalam "icic aptikom").
  const specific = hits.filter((h) => !hits.some((o) => o !== h && o.start <= h.start && o.end >= h.end && (o.end - o.start) > (h.end - h.start)))
  const out: ClaimGuardViolation[] = []
  const seen = new Set<string>()
  // Untuk tiap tahun di kalimat (`ys` = awal, `ye` = akhir tahun dalam teks datar).
  for (const ym of flat.matchAll(YEAR_RE)) {
    const ys = ym.index ?? 0
    const ye = ys + ym[0].length
    // `near(h)`: jarak antara kunci `h` dan tahun, atau null bila terlalu jauh. Kunci sebelum tahun (maks 30 karakter) = jarak
    // sebenarnya; kunci sesudah tahun (maks 12 karakter) = jarak + 1000 (kalah dari yang sebelum tahun).
    const near = (h: KeyHit): number | null => {
      if (h.end <= ys && ys - h.end <= 30) return ys - h.end
      if (h.start >= ye && h.start - ye <= 12) return h.start - ye + 1000
      return null
    }
    const candidates = specific
      .map((h) => ({ h, d: near(h) }))
      // Type guard `c is { h: KeyHit; d: number }`: membuang pasangan yang `d`-nya null sekaligus meyakinkan TypeScript bahwa
      // sisanya `d`-nya angka.
      .filter((c): c is { h: KeyHit; d: number } => c.d !== null)
      // Tahun milik kunci terdekat; kunci lain di antara kunci itu dan tahun mengambil tahunnya.
      .filter((c) => !specific.some((o) => o !== c.h && o.start >= c.h.end && o.end <= ys))
      .sort((a, b) => a.d - b.d)
    if (candidates.length === 0) continue
    // `candidates[0].d` = jarak terdekat (array sudah diurut menaik). `group` = semua kunci dengan jarak sama (bisa lebih dari satu).
    // Bila salah satu kunci di `group` punya tahun yang sama dengan tahun di teks, dianggap benar (tidak ada pelanggaran).
    const best = candidates[0].d
    const group = candidates.filter((c) => c.d === best).map((c) => c.h)
    if (group.some((h) => h.fact.year === ym[0])) continue
    const fact = group[0].fact
    const code = `achievement_year:${fact.keys[0]}:${ym[0]}`
    if (seen.has(code)) continue
    seen.add(code)
    out.push({
      kind: 'achievement_year',
      sentence,
      claim: `${fact.title} ${ym[0]}`,
      code,
      message: `Tahun "${ym[0]}" untuk "${fact.title}" tidak sesuai profilmu (${fact.year}).`,
    })
  }
  return out
}

// ───────────────────────────────────────────────────────────── 3. IPK dan pernyataan "tidak ada di profil"

/**
 * Membaca IPK dari baris `education`.
 * Langkah: bukan array -> []; untuk tiap baris: `String(r.gpa ?? '').replace(',', '.')` mengubah koma desimal menjadi titik
 * lalu `Number(...)`; lewati bila `gpa` null/undefined/kosong, bukan angka sah, atau <= 0; skala = `max_gpa` bila angka positif, jika
 * tidak 4. Nilai kembali: array GpaFact.
 */
export function gpaFactsFromRows(rows: unknown): GpaFact[] {
  if (!Array.isArray(rows)) return []
  const out: GpaFact[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const value = Number(String(r.gpa ?? '').replace(',', '.'))
    if (r.gpa === null || r.gpa === undefined || String(r.gpa).trim() === '' || !Number.isFinite(value) || value <= 0) continue
    const scale = Number(r.max_gpa)
    out.push({ value, scale: Number.isFinite(scale) && scale > 0 ? scale : 4 })
  }
  return out
}

/**
 * educationPromptLines: baris pendidikan untuk prompt (maks 3 baris pendidikan), memuat IPK dan status studi.
 * Parameter: `rows` (baris `education`). Nilai kembali: array string, satu per pendidikan.
 * Bentuk satu baris: "- <gelar> in <bidang>, <institusi>, <mulai> to <selesai>, currently studying, GPA 3.79/4.00" (bagian yang tidak ada dilewati).
 * Langkah: ambil 3 baris pertama; rapikan teks (`clean`); lewati bila tanpa gelar dan tanpa institusi; "present" bila `is_current`;
 * "currently studying" bila `is_current === true` atau `end_year == null` (`== null` benar untuk null DAN undefined); IPK memakai
 * `toFixed(2)` = dua desimal; `.filter(Boolean)` membuang bagian kosong.
 * Kalau diubah: menghapus "currently studying" membuat model menulis "I hold a degree" untuk mahasiswa yang belum lulus.
 */
/** Baris prompt pendidikan (paling banyak tiga), memuat IPK dan status studi supaya model tidak menyebutnya "tidak ada". */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function educationPromptLines(rows: unknown): string[] {
  if (!Array.isArray(rows)) return []
  const lines: string[] = []
  for (const raw of rows.slice(0, 3)) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    // `clean(v)`: string dirapikan (deretan spasi `\s+` menjadi satu spasi, di-trim); selain string menjadi ''.
    const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
    const degree = clean(r.degree)
    const field = clean(r.field_of_study)
    const school = clean(r.institution)
    if (!degree && !school) continue
    const start = r.start_year ? String(r.start_year) : ''
    const end = r.is_current === true ? 'present' : r.end_year ? String(r.end_year) : ''
    const gpa = gpaFactsFromRows([r])[0]
    // Rakitan baris: gelar+bidang (`field && ...` menghasilkan string "in <bidang>" bila bidang ada, kalau tidak string kosong yang
    // dibuang `filter(Boolean)`), institusi, rentang tahun ("?" bila tidak diketahui), penanda masih kuliah, dan IPK.
    const parts = [
      [degree, field && `in ${field}`].filter(Boolean).join(' '),
      school,
      start || end ? `${start || '?'} to ${end || '?'}` : '',
      r.is_current === true || r.end_year == null ? 'currently studying' : '',
      gpa ? `GPA ${gpa.value.toFixed(2)}/${gpa.scale.toFixed(2)}` : '',
    ].filter(Boolean)
    lines.push(`- ${parts.join(', ')}`)
  }
  return lines
}

/**
 * Pecahan regex: kata kunci IPK dalam Indonesia dan Inggris ("ipk", "gpa", "cgpa", "ip kumulatif", "indeks prestasi
 * (kumulatif)", "grade point average", "cumulative grade point average"). `\s+` = spasi fleksibel; `(?:\s+kumulatif)?` = opsional.
 */
const GPA_KEY = 'ipk|gpa|cgpa|ip\\s+kumulatif|indeks\\s+prestasi(?:\\s+kumulatif)?|grade\\s+point\\s+average|cumulative\\s+grade\\s+point\\s+average'
/**
 * Pecahan regex: angka IPK dengan WAJIB ada bagian desimal: `\d{1,2}` (1-2 digit) lalu `(?:[.,]\d{1,2})` (titik atau koma +
 * 1-2 digit). Kelompok desimal TIDAK opsional (tidak ada `?`), jadi bilangan bulat seperti "4" tidak dianggap IPK.
 */
const GPA_NUM = '\\d{1,2}(?:[.,]\\d{1,2})'
/**
 * Bentuk "<kata kunci> ... <angka>": `\b(?:GPA_KEY)\b([^\d\n]{0,24}?)(GPA_NUM)(?!\d)` flag `g` `i` `u`.
 * Kelompok 1 = teks sela 0-24 karakter bukan digit dan bukan baris baru, lazy (mis. " of ", ": ", " sebesar ").
 * Kelompok 2 = angkanya; `(?!\d)` = tidak diikuti digit lagi. Contoh: "GPA of 3.75" atau "IPK: 3,79".
 */
const GPA_AFTER_RE = new RegExp(`\\b(?:${GPA_KEY})\\b([^\\d\\n]{0,24}?)(${GPA_NUM})(?!\\d)`, 'giu')
/**
 * Bentuk "<angka> [/skala] <kata kunci>": `(?<![\d.,])(GPA_NUM)(?:\s*(?:/|dari|out of)\s*\d(?:[.,]\d+)?)?\s*(?:GPA_KEY)\b`.
 * `(?<![\d.,])` angka tidak didahului digit/titik/koma. Kelompok 1 = angka. Bagian opsional `(?:\s*(?:/|dari|out of)\s*\d(?:[.,]\d+)?)?`
 * = skala seperti "/4.00", "dari 4", "out of 4". Lalu kata kunci. Contoh: "3.79/4.00 GPA".
 */
const GPA_BEFORE_RE = new RegExp(`(?<![\\d.,])(${GPA_NUM})(?:\\s*(?:/|dari|out of)\\s*\\d(?:[.,]\\d+)?)?\\s*(?:${GPA_KEY})\\b`, 'giu')
/**
 * Kata yang menandai angka IPK sebagai SYARAT lowongan, bukan klaim kandidat ("minimal", "minimum", "min", "at least",
 * "syarat", "requirement", "di atas", "above", ">=", "≥", ...). Dipakai pada teks sebelum angka. `\bmin\b` = kata "min" utuh.
 */
const REQUIREMENT_BEFORE = /minimal|minimum|\bmin\b|at least|syarat|requirement|required|di atas|above|setidaknya|paling rendah|threshold|batas|>=|≥|lebih dari|exceed/i
/**
 * Penanda syarat SESUDAH angka (16 karakter): "or above", "or higher", "atau di atas(nya)", "ke atas", "+", dan seterusnya.
 * `^\s*` = awal teks sesudah spasi. `(?:nya)?` = akhiran "nya" opsional.
 */
const REQUIREMENT_AFTER = /^\s*(?:or above|or higher|or better|or more|atau di atas(?:nya)?|atau lebih|ke atas|keatas|\+|and above|dan di atas)/i

/**
 * Memeriksa klaim IPK pada satu kalimat terhadap data pendidikan.
 * Parameter: `sentence`, `facts` (daftar GpaFact). Nilai kembali: pelanggaran jenis 'gpa' (kode `gpa:<angka>`).
 * Langkah kerja: tiap angka IPK yang ditemukan (bentuk after, lalu before) diperiksa fungsi `check`:
 * 1. Lewati bila konteks sebelum/sesudahnya menandakan syarat lowongan.
 * 2. Ubah koma jadi titik; bila bukan angka sah, lewati.
 * 3. Dianggap benar bila selisih dengan IPK profil < 0.005, ATAU dengan IPK profil yang dibulatkan ke 1 desimal
 *    (`Math.round(value * 10) / 10`: 3.79 menjadi 3.8, jadi menulis "3.8" masih lolos).
 * 4. Selain itu catat pelanggaran; pesan berbeda bila profil tidak punya IPK sama sekali.
 * Kalau diubah: bila penyaring syarat dibuang, "minimum GPA of 3.25" dari deskripsi lowongan dihitung klaim kandidat.
 */
function gpaViolations(sentence: string, facts: GpaFact[]): ClaimGuardViolation[] {
  const out: ClaimGuardViolation[] = []
  const check = (raw: string, between: string, afterIdx: number) => {
    if (REQUIREMENT_BEFORE.test(between) || REQUIREMENT_AFTER.test(sentence.slice(afterIdx, afterIdx + 16))) return
    const n = Number(raw.replace(',', '.'))
    if (!Number.isFinite(n)) return
    const ok = facts.some((f) => Math.abs(n - f.value) < 0.005 || Math.abs(n - Math.round(f.value * 10) / 10) < 0.005)
    if (ok) return
    out.push({
      kind: 'gpa',
      sentence,
      claim: raw,
      code: `gpa:${raw.replace(',', '.')}`,
      message:
        facts.length === 0
          ? `IPK ${raw} tidak ada di data pendidikanmu.`
          : `IPK ${raw} berbeda dari data pendidikanmu (${facts.map((f) => f.value.toFixed(2)).join(', ')}).`,
    })
  }
  // Konteks "between": 14 karakter sebelum kata kunci ditambah teks sela (kelompok 1) digabung, lalu diuji dengan
  // REQUIREMENT_BEFORE; teks 16 karakter sesudah angka diuji dengan REQUIREMENT_AFTER (dalam `check`).
  // "Minimum GPA of 3.25/4.00" (syarat lowongan): kata syarat bisa tepat sebelum kata IPK atau GPA, atau di antaranya.
  for (const m of sentence.matchAll(GPA_AFTER_RE)) {
    const start = m.index ?? 0
    check(m[2], `${sentence.slice(Math.max(0, start - 14), start)} ${m[1]}`, start + m[0].length)
  }
  for (const m of sentence.matchAll(GPA_BEFORE_RE)) {
    // Untuk bentuk "angka lalu kata kunci": hanya teks 14 karakter sebelum angka dipakai menilai konteks syarat.
    const before = sentence.slice(Math.max(0, (m.index ?? 0) - 14), m.index ?? 0)
    check(m[1], before, (m.index ?? 0) + m[0].length)
  }
  return out
}

/**
 * Regex penanda pernyataan "data ini tidak ada di profil" (flag `i`). Tiga pilihan dipisah `|`:
 * 1. Indonesia: `(?:tidak|belum)\s+(?:ada|tercantum|tertulis|ditemukan|disebutkan|dicantumkan|terdapat|tersedia)\s+(?:di|dalam|pada)\s+(?:profil|data|cv)`
 *    contoh "tidak ada di profil".
 * 2. Inggris: `(?:not|isn['’]t|aren['’]t)\s+(?:listed|mentioned|found|stated|included|present|provided|available|shown|in)\s*(?:in|on|from)?\s*(?:the |your |his |her |their )?(?:candidate(?:'s)? )?(?:profile|data|cv|resume)`
 *    contoh "is not listed in the profile", "isn't mentioned in your CV". `\s*(?:in|on|from)?\s*` boleh tanpa kata depan.
 * 3. `missing from (?:the |your )?(?:profile|data)`: contoh "missing from the profile".
 */
const MISSING_RE =
  /(?:tidak|belum)\s+(?:ada|tercantum|tertulis|ditemukan|disebutkan|dicantumkan|terdapat|tersedia)\s+(?:di|dalam|pada)\s+(?:profil|data|cv)|(?:not|isn['’]t|aren['’]t)\s+(?:listed|mentioned|found|stated|included|present|provided|available|shown|in)\s*(?:in|on|from)?\s*(?:the |your |his |her |their )?(?:candidate(?:'s)? )?(?:profile|data|cv|resume)|missing from (?:the |your )?(?:profile|data)/i
/**
 * Kata-kata yang menandai kalimat tentang pendidikan (status mahasiswa, gelar, universitas, jurusan, lulus, student, ...).
 * `graduat` tanpa akhiran sengaja memotong supaya cocok "graduate", "graduated", "graduation".
 */
const EDUCATION_TOPIC = /status mahasiswa|tingkat akhir|fresh graduate|mahasiswa|pendidikan|education|degree|gelar|universitas|university|jurusan|lulus|graduat|student/i
/**
 * Kata IPK utuh (`\b...\b`): ipk, gpa, cgpa.
 */
const GPA_TOPIC = /\b(?:ipk|gpa|cgpa)\b/i

/**
 * Menangkap kalimat yang bilang sebuah data "tidak ada di profil" padahal ada.
 * Langkah kerja:
 * 1. Kalimat tidak cocok MISSING_RE -> tidak ada pelanggaran.
 * 2. Kumpulkan topik yang disebut dan datanya ADA: 'gpa' (ada IPK dan kalimat menyebut IPK), 'education' (ada pendidikan dan
 *    kalimat menyebut topik pendidikan), `language:<kunci>` (nama bahasa profil muncul di kalimat).
 * 3. Tanpa topik -> kosong; selain itu satu pelanggaran dengan topik pertama.
 * Kalau diubah: bila cek data-ada dibuang, kalimat jujur "IPK tidak ada di profil" (saat memang kosong) ikut ditolak.
 */
function missingFactViolations(sentence: string, facts: ClaimFacts): ClaimGuardViolation[] {
  if (!MISSING_RE.test(sentence)) return []
  const topics: string[] = []
  if (facts.gpa && facts.gpa.length > 0 && GPA_TOPIC.test(sentence)) topics.push('gpa')
  if (facts.hasEducation && EDUCATION_TOPIC.test(sentence)) topics.push('education')
  for (const l of facts.languages ?? []) {
    // Regex dinamis nama bahasa dari profil: `(?<![\p{L}])NAMA(?![\p{L}])` flag `i` `u`: nama bahasa sebagai kata utuh.
    if (new RegExp(`(?<![\\p{L}])${esc(l.name)}(?![\\p{L}])`, 'iu').test(sentence)) topics.push(`language:${l.key}`)
  }
  if (topics.length === 0) return []
  return [
    {
      kind: 'missing_fact',
      sentence,
      claim: topics[0],
      code: `missing_fact:${topics[0]}`,
      message: `Kalimat menyebut data "${topics[0]}" tidak ada di profil, padahal ada.`,
    },
  ]
}

// ───────────────────────────────────────────────────────────── gabungan

/**
 * findClaimGuardViolations: menjalankan semua pemeriksa pada tiap kalimat.
 * Parameter: `text`, `facts` (null = tidak memeriksa). Nilai kembali: semua pelanggaran, urut sesuai kalimat.
 * Langkah: pecah teks per kalimat (`SENTENCE_SPLIT`), rapikan, buang kalimat kosong (`filter(Boolean)`); tiap pemeriksa hanya
 * jalan bila datanya ada (`facts.languages`, `facts.gpa`, `facts.achievements` tidak kosong); `missingFactViolations` selalu jalan.
 * `out.push(...larik)` = spread, menambahkan semua elemen larik ke `out`.
 * Kalau diubah: pemeriksa baru ditambahkan di loop ini.
 */
/** Semua pelanggaran di `text`, kalimat demi kalimat. Pemeriksaan yang datanya `null` atau tidak diisi dilewati. */
export function findClaimGuardViolations(text: string, facts: ClaimFacts | null | undefined): ClaimGuardViolation[] {
  if (!facts || !text) return []
  const out: ClaimGuardViolation[] = []
  for (const sentence of text.split(SENTENCE_SPLIT).map((s) => s.trim()).filter(Boolean)) {
    if (facts.languages) out.push(...languageViolations(sentence, facts.languages))
    if (facts.gpa) out.push(...gpaViolations(sentence, facts.gpa))
    if (facts.achievements && facts.achievements.length > 0) out.push(...achievementViolations(sentence, facts.achievements))
    out.push(...missingFactViolations(sentence, facts))
  }
  return out
}

/**
 * applyClaimGuards: titik masuk utama. Menulis ulang yang aman ditulis ulang, lalu memeriksa sisanya.
 *
 * Parameter: `text` = teks AI; `facts` = ClaimFacts (null = teks dikembalikan apa adanya).
 * Nilai kembali: `{ text, rewritten, violations }`: teks setelah perbaikan, apakah ada yang diubah, dan pelanggaran yang tersisa.
 * Langkah kerja:
 * 1. Tulis ulang klaim bahasa berlebihan (`rewriteLanguageOverclaims`).
 * 2. Bila ada fakta pengalaman: untuk kalimat yang menyebut bidang teknis, "N tahun pengalaman" yang lebih besar dari tahun kerja
 *    teknis diubah menjadi "sekitar X tahun" / "about X years" (atau kata "pengalaman"/"experience" saja bila < 1 tahun).
 * 3. Untuk gelar yang sedang ditempuh: "I hold/earned/graduated with a <gelar>" menjadi "I am currently pursuing ..." (dan versi Indonesia).
 * 4. Hapus ", and I am still studying" yang menjadi mubazir.
 * 5. Periksa hasil akhir dengan `findClaimGuardViolations`.
 * Efek samping: tidak ada (murni). Dipanggil dari api/routes/ai.ts, ai-pipeline.service.ts, approval-regenerate.service.ts, extension-planner.ts.
 * Kalau diubah: tanpa langkah 5, klaim IPK/tahun penghargaan salah lolos tanpa deteksi.
 */
/** Tulis ulang yang bisa ditulis ulang (kemahiran bahasa), lalu laporkan sisanya. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function applyClaimGuards(text: string, facts: ClaimFacts | null | undefined): { text: string; rewritten: boolean; violations: ClaimGuardViolation[] } {
  if (!facts) return { text, rewritten: false, violations: [] }
  // `r` = hasil penulisan ulang bahasa bila ada data bahasa; kalau tidak, objek dengan teks asli dan `changed: false`.
  const r = facts.languages ? rewriteLanguageOverclaims(text, facts.languages) : { text, changed: false }
  let guarded = r.text
  if (facts.experience) {
    // `tech`: regex kata teknis (software, developer, full-stack, python, blockchain, ...). Flag `i` = tidak peka huruf besar-kecil
    // (jadi "AI" juga cocok "ai"). `(?:develop(?:er|ment)?)` = "develop", "developer", atau "development". `full[- ]?stack` = "fullstack",
    // "full-stack", "full stack". `web\s?3` = "web3" atau "web 3". `\b...\b` = kata utuh.
    const tech = /\b(?:software|develop(?:er|ment)?|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|machine learning|QA|SDET|testing|engineer(?:ing)?|Python|JavaScript|programming|ERP|teknologi|perangkat lunak|pemrograman)\b/i
    // `split(/(\n|(?<=[.!?])\s+)/)`: memecah teks pada baris baru atau spasi sesudah tanda akhir kalimat. Karena ada tanda kurung
    // penangkap `( ... )`, pemisah ikut tersimpan di array hasil, sehingga `.join('')` di akhir mengembalikan teks utuh dengan
    // spasi/baris asli.
    guarded = guarded.split(/(\n|(?<=[.!?])\s+)/).map((part) => {
      if (!tech.test(part)) return part
      // Regex `/\b(\d+(?:\.\d+)?)\s+(years?|tahun)(\s+(?:of\s+)?(?:work\s+)?(?:experience|pengalaman)|\s+pengalaman)/gi`:
      // - kelompok 1 `(\d+(?:\.\d+)?)` angka bulat atau desimal ("3", "1.5");
      // - kelompok 2 `(years?|tahun)` satuan;
      // - kelompok 3 `(\s+(?:of\s+)?(?:work\s+)?(?:experience|pengalaman)|\s+pengalaman)` akhiran ("of work experience", "experience", "pengalaman").
      // Callback menerima `(match, n, unit, suffix, offset)`: seluruh teks cocok, ketiga kelompok, dan posisinya di `part`.
      return part.replace(/\b(\d+(?:\.\d+)?)\s+(years?|tahun)(\s+(?:of\s+)?(?:work\s+)?(?:experience|pengalaman)|\s+pengalaman)/gi, (match, n: string, unit: string, suffix: string, offset: number) => {
        // `following` = teks sesudah klaim, dipakai menilai apakah klaim itu menyebut bidang teknis.
        const following = part.slice(offset + match.length)
        // Hanya klaim berbentuk "N years of experience <di/in/across/with ...> <bidang teknis>" yang dikoreksi: sambungan
        // (`^\s*,?\s*(?:across|in|with|mostly\s+in|and\s+I\s+work\s+in|di\s+bidang|dalam|sebagai)\b`) harus ada DAN teks sesudahnya
        // memuat kata teknis; kalau tidak, klaim dibiarkan (`return match`).
        if (!/^\s*,?\s*(?:across|in|with|mostly\s+in|and\s+I\s+work\s+in|di\s+bidang|dalam|sebagai)\b/i.test(following) || !tech.test(following)) return match
        if (Number(n) <= facts.experience!.relevantYears) return match
        // Tahun teknis yang boleh disebut: `Math.floor(relevantYears + 1 / 365)` = relevantYears ditambah toleransi sekitar satu hari
        // (`1 / 365`), dibulatkan ke bawah. Bila hasil < 1, seluruh frasa "N years of experience" diganti kata "experience" (atau "pengalaman") saja; selain itu
        // diganti "about X years ..." / "sekitar X tahun ..." (baris berikutnya).
        const years = Math.floor(facts.experience!.relevantYears + 1 / 365)
        return years < 1 ? (unit.toLowerCase().startsWith('tahun') ? 'pengalaman' : 'experience') : (unit.toLowerCase().startsWith('tahun') ? `sekitar ${years} tahun${suffix}` : `about ${years} ${years === 1 ? 'year' : 'years'}${suffix}`)
      })
    }).join('')
  }
  // Tiap gelar yang sedang ditempuh (belum lulus). `?? []` = larik kosong bila tidak ada.
  for (const degree of facts.currentDegrees ?? []) {
    // Regex dinamis: `\bI\s+(?:hold|have\s+earned|earned|graduated\s+with)\s+(a|an|my)\s+(GELAR)(?![\p{L}])` flag `giu`.
    // Kelompok 1 = kata sandang (a/an/my), kelompok 2 = gelar yang sudah di-escape. Penggantian `'I am currently pursuing $1 $2'`
    // memakai `$1`/`$2` = isi kelompok 1 dan 2. Contoh: "I hold a B.Sc. in ..." menjadi "I am currently pursuing a B.Sc. in ...".
    const pattern = new RegExp(`\\bI\\s+(?:hold|have\\s+earned|earned|graduated\\s+with)\\s+(a|an|my)\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    guarded = guarded.replace(pattern, 'I am currently pursuing $1 $2')
    // Versi Indonesia: `\bSaya\s+(?:memiliki|meraih|telah\s+meraih|lulus\s+dengan)\s+gelar\s+(GELAR)(?![\p{L}])`, diganti
    // 'Saya sedang menempuh gelar $1'.
    const indonesian = new RegExp(`\\bSaya\\s+(?:memiliki|meraih|telah\\s+meraih|lulus\\s+dengan)\\s+gelar\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    guarded = guarded.replace(indonesian, 'Saya sedang menempuh gelar $1')
  }
  // Regex `/,?\s+and I am still studying\b/gi` : koma opsional, spasi, frasa "and I am still studying". Dihapus (diganti ''), tetapi hanya
  // bila teks sudah memuat "currently pursuing" (callback mengembalikan `''` atau `m` = tidak diubah).
  guarded = guarded.replace(/,?\s+and I am still studying\b/gi, (m) => /currently pursuing/i.test(guarded) ? '' : m)
  return { text: guarded, rewritten: r.changed || guarded !== r.text, violations: findClaimGuardViolations(guarded, facts) }
}

/**
 * dropViolatingSentences: membuang kalimat pelanggar dari teks pendek (misalnya strategi `aiNotes`).
 * Parameter: `text`, `violations`. Nilai kembali: teks tanpa kalimat pelanggar; tanpa pelanggaran, teks apa adanya.
 * Langkah: kumpulkan kalimat pelanggar di `Set`; pecah per baris (`\n`), tiap baris per kalimat (`(?<=[.!?])\s+`), buang yang ada di
 * Set, gabung lagi dengan spasi; hapus baris kosong beruntun (baris kosong hanya dipertahankan bila baris sebelumnya tidak
 * kosong); gabung dengan `\n`; `trim`. Paragraf dan jeda baris lain tidak berubah.
 */
/** Buang kalimat yang melanggar dari teks pendek seperti strategi (`aiNotes`). Paragraf dan jeda baris lain tidak berubah. */
export function dropViolatingSentences(text: string, violations: ClaimGuardViolation[]): string {
  if (violations.length === 0) return text
  const bad = new Set(violations.map((v) => v.sentence))
  return text
    .split('\n')
    .map((line) =>
      line
        // Memecah baris menjadi kalimat pada spasi sesudah . ! ? (lookbehind), tanpa kehilangan tanda baca.
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !bad.has(s.trim()))
        .join(' ')
    )
    // Argumen kedua dan ketiga `filter` = indeks dan array penuh. Baris dipertahankan bila TIDAK kosong, atau kosong tetapi baris
    // sebelumnya (`all[i - 1]`) tidak kosong. `?.` dan `?? ''` mengamankan indeks -1 pada baris pertama.
    .filter((line, i, all) => line.trim() !== '' || (all[i - 1]?.trim() ?? '') !== '')
    .join('\n')
    .trim()
}

/**
 * experienceFacts: menghitung tahun pengalaman total dan tahun pengalaman teknis dari `work_experiences`.
 * Parameter: `rows` (baris riwayat kerja). Nilai kembali: `{ totalYears, relevantYears }`, atau null bila datanya tidak bisa dipakai.
 * Langkah kerja:
 * 1. Bukan array -> null. Ada baris tetapi tak satu pun punya kolom `role_title` atau `description` (artinya data dibaca tanpa
 *    kolom itu, tidak bisa menilai teknis) -> null.
 * 2. Tiap baris: tanggal mulai dan akhir (`Date.parse`; `is_current` memakai sekarang); lewati bila tidak sah atau akhir <= mulai;
 *    akhir dibatasi `now` (tanggal masa depan tidak dihitung).
 * 3. Semua periode masuk `all`; periode yang judul perannya bukan `nonTech` dan judul+deskripsinya cocok regex `tech` masuk `technical`.
 * 4. Tidak ada periode sah -> null. Selain itu `years(...)` menggabungkan periode tumpang tindih.
 * Nilai kembali dalam tahun (desimal).
 * Kalau diubah: tanpa penggabungan periode, dua pekerjaan paralel menggandakan jumlah tahun.
 */
/** Durations are unions of valid date ranges; unknown dates are excluded, never guessed. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function experienceFacts(rows: unknown): { totalYears: number; relevantYears: number } | null {
  if (!Array.isArray(rows)) return null
  // `'role_title' in r` = operator `in` memeriksa apakah properti ADA pada objek. Tujuannya: data yang dibaca tanpa kolom peran
  // tidak boleh dipakai menyimpulkan "tidak ada pengalaman teknis".
  if (rows.length > 0 && !rows.some((r) => r && typeof r === 'object' && ('role_title' in r || 'description' in r))) return null
  const all: Array<[number, number]> = []
  const technical: Array<[number, number]> = []
  // Regex kata teknis untuk pengalaman: daftar kata utuh (`\b...\b`, flag `i`). Perhatikan: karena flag `i` dan kata pendek
  // seperti `IT`, `AI`, `ML`, `data`, `system`, `tech`, kata sehari-hari "it" atau "data" di deskripsi juga cocok.
  const tech = /\b(?:software|developer|development|engineer|programmer|programming|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|ML|QA|SDET|tester|testing|data|IT|informatics|information systems|teaching assistant IS|ERP|tech|system|lead dev)\b/i
  // Peran yang pasti bukan teknis (pelatih kebugaran, staf mahasiswa, kantor pemasaran): dikecualikan dari `technical` walau deskripsinya
  // cocok `tech`.
  const nonTech = /\b(?:fitness coach|student staff|marketing office)\b/i
  const now = Date.now()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    // `Date.parse(...)` mengubah teks tanggal menjadi milidetik sejak 1970 (NaN bila tidak sah). Baris `is_current === true`
    // memakai `now` sebagai akhir. `Number.isFinite` menyaring NaN.
    const start = Date.parse(String(row.start_date ?? ''))
    const end = row.is_current === true ? now : Date.parse(String(row.end_date ?? ''))
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    // Tuple `[mulai, akhir]` dalam milidetik; akhir dibatasi `Math.min(end, now)`.
    const interval: [number, number] = [start, Math.min(end, now)]
    if (interval[1] <= start) continue
    all.push(interval)
    const title = String(row.role_title ?? '')
    // Periode ikut hitungan teknis bila peran bukan nonTech dan teks (judul + spasi + deskripsi) cocok `tech`.
    if (!nonTech.test(title) && tech.test(title + ' ' + String(row.description ?? ''))) technical.push(interval)
  }
  if (!all.length) return null
  // Menghitung total tahun dari kumpulan periode dengan menggabungkan yang tumpang tindih.
  // Langkah: urutkan menurut awal (`sort` mengubah array di tempat); jaga satu blok berjalan `[start, end]`; bila periode berikut
  // mulai SETELAH blok berakhir (`a > end`), tambahkan panjang blok ke `total` lalu mulai blok baru, selain itu perpanjang
  // akhir blok (`Math.max`). Terakhir `(total + end - start)` dibagi milidetik per tahun (365,2425 hari * 86.400.000 ms per hari).
  // Variabel `start`/`end`/`total` di sini terpisah dari `start`/`end` di dalam loop di atas (cakupan berbeda).
  const years = (intervals: Array<[number, number]>) => {
    intervals.sort((a, b) => a[0] - b[0])
    let total = 0, start = 0, end = 0
    for (const [a, b] of intervals) {
      if (a > end) { total += end - start; start = a; end = b } else end = Math.max(end, b)
    }
    return (total + end - start) / (365.2425 * 86400000)
  }
  return { totalYears: years(all), relevantYears: years(technical) }
}

/**
 * buildClaimFacts: merakit semua fakta dari baris database.
 * Parameter: `rows` = `{ skills, education, achievements, workExperiences }` (semua opsional, unknown).
 * Nilai kembali: ClaimFacts.
 * Catatan penting: `languages` dan `achievements` SELALU diisi (bisa larik kosong) walau datanya tidak diberikan. Larik kosong berarti
 * "pengguna tidak punya data ini" dan membuat klaim apa pun tentangnya ditolak. Pemanggil yang memang tidak membaca data itu harus
 * menimpanya dengan `null` (api/routes/ai.ts melakukannya: `facts.languages = null`, `facts.achievements = null`).
 * Kalau diubah: bila `languages` diganti `null` saat kosong, klaim bahasa palsu pada profil tanpa bahasa tidak lagi tertangkap.
 */
/** Satu paket fakta dari baris database: `user_skills`, `education`, dan `achievements`. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function buildClaimFacts(rows: { skills?: unknown; education?: unknown; achievements?: unknown; workExperiences?: unknown }): ClaimFacts {
  const education = Array.isArray(rows.education) ? rows.education : []
  // Fakta pengalaman hanya dihitung bila `workExperiences` array tidak kosong; selain itu null.
  const experience = Array.isArray(rows.workExperiences) && rows.workExperiences.length ? experienceFacts(rows.workExperiences) : null
  // Gelar yang sedang ditempuh: baris dengan `is_current === true` atau tanpa tahun lulus (`end_year == null`), diambil `degree`-nya
  // yang di-trim; `filter(Boolean)` membuang yang kosong. `(e: any)` dipakai karena baris DB tidak bertipe.
  const currentDegrees = education.filter((e: any) => e && (e.is_current === true || e.end_year == null)).map((e: any) => typeof e.degree === 'string' ? e.degree.trim() : '').filter(Boolean)
  return {
    languages: languageFactsFromRows(rows.skills),
    gpa: gpaFactsFromRows(education),
    achievements: achievementYearFacts(rows.achievements),
    hasEducation: education.length > 0,
    // Spread bersyarat: properti `experience` / `currentDegrees` hanya ada bila nilainya ada; `{}` menyisipkan tidak ada apa-apa.
    ...(experience ? { experience } : {}),
    ...(currentDegrees.length ? { currentDegrees } : {}),
  }
}

/**
 * claimGuardRules: aturan tambahan untuk prompt model (Bahasa Inggris) sesuai data yang tersedia, supaya model sejak awal
 * tidak mengarang. Parameter: `facts` (null -> []). Nilai kembali: array string aturan. Aturan dibuat hanya bila datanya ada:
 * pengalaman (jangan menukar pengalaman total dengan teknis), gelar yang sedang ditempuh, tingkat bahasa, tahun penghargaan, dan
 * pendidikan/IPK (jangan bilang "tidak ada" dan jangan menjadikan syarat lowongan sebagai fakta kandidat).
 * Kalau diubah: menghapus aturan hanya menambah beban pemeriksa regex (`applyClaimGuards`) karena model lebih sering melanggar.
 */
/** Aturan prompt (Bahasa Inggris, seperti prompt lain) sesuai data yang tersedia. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function claimGuardRules(facts: ClaimFacts | null | undefined): string[] {
  if (!facts) return []
  const rules: string[] = []
  if (facts.experience) rules.push(`Total work experience: ${facts.experience.totalYears.toFixed(1)} years; technical experience: ${facts.experience.relevantYears.toFixed(1)} years. Never attribute total work experience to a technical field; use only technical experience for technical claims.`)
  if (facts.currentDegrees?.length) rules.push('Currently studying (expected graduation unknown when no end year is provided). For degrees currently being studied, say currently pursuing; never claim to hold, have earned or have graduated with them.')
  if (facts.languages) {
    rules.push(
      facts.languages.length > 0
        ? 'Language ability: describe each language exactly at the level listed above. Say "fluent", "native" or "bilingual" only for level 4-5 ("native" only for level 5). Describe level 3 as working or intermediate proficiency, and level 1-2 as basic. Never mention a language that is not listed.'
        : 'Language ability: the candidate data lists no languages. Do not claim fluency or any proficiency level in any language.'
    )
  }
  if (facts.achievements && facts.achievements.length > 0) {
    rules.push('Dates: when you mention an award or publication, use the year shown for it in the achievements list. Never use a different year.')
  }
  if (facts.gpa || facts.hasEducation) {
    rules.push(
      'Education: if the candidate data lists education, a GPA or a student status, never say it is missing from the profile. State a GPA only exactly as listed. Never present a requirement from the job posting (for example a minimum GPA) as a fact about the candidate.'
    )
  }
  return rules
}

/**
 * violationCodes: daftar kode alasan yang unik. `new Set(...)` membuang duplikat, spread `[...]` mengubahnya kembali ke array.
 * Dipakai pemanggil sebagai alasan penolakan hasil model.
 */
/** Kode alasan untuk daftar penolakan (mis. `reasons` pemeriksa esai). */
export const violationCodes = (violations: ClaimGuardViolation[]): string[] => [...new Set(violations.map((v) => v.code))]
