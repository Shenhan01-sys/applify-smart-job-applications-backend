/**
 * services/degree-facts.ts: jawaban deterministik untuk pertanyaan formulir tentang PENDIDIKAN (jenjang gelar, "sudah lulus atau belum", tahun lulus) dan IPK/GPA.
 *
 * PERAN FILE
 * Formulir lamaran sering bertanya: "Have you completed your Bachelor Degree?", "Was your first degree completed before 2024?", "What is your highest education level?", atau "GPA (out of 4)". Model AI mudah menjawab "Yes" padahal gelar pengguna masih berjalan.
 * File ini menjawab pertanyaan jenis itu dari data tabel `education` secara deterministik. Bila jawaban tidak bisa dipastikan secara jujur dari data (tahun lulus kosong untuk gelar yang berjalan, pertanyaan ambigu, skala IPK berbeda), hasilnya `{ ask: true }`:
 * kolom itu menjadi pertanyaan untuk pengguna, bukan ditebak. Hasil `null` berarti "bukan pertanyaan jenis ini" sehingga pemanggil memakai jalur lain. Semua fungsi murni (tanpa database dan jaringan).
 * Berkas ini memuat penanda BEKU (UAT-018, hasil uji end-to-end 3 Des 2026): jangan ubah perilaku pemecahan IPK dua kolom.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (`degreeOptionFor`, `degreeQuestionOutcome`, `gpaQuestionOutcome`, `splitGpaControls`, `isHighSchoolEducation`, dst.) saat menyusun rencana isian pada POST /api/extension/plan-form (api/routes/extension.ts).
 * - Dipakai services/extension-repeatable-sections.ts (`educationYear`) untuk membaca tahun dari kolom pendidikan.
 * - Memanggil services/option-match.ts (`matchOptionStrict`: mencocokkan sebuah teks dengan daftar pilihan dropdown secara ketat).
 * - Tes: tests/extension-planner-degree.test.ts dan tests/extension-planner-gpa.test.ts.
 *
 * ANALOGI LARAVEL
 * Mirip kelas helper/Rule yang menerjemahkan pertanyaan formulir menjadi jawaban dari model `Education`, seperti sekumpulan accessor dan aturan validasi dengan hasil tiga kemungkinan: jawaban, "tanya pengguna", atau "bukan urusanku".
 *
 * DAFTAR ISI
 * - DegreeLevel, HIGH_SCHOOL_*_RE, isHighSchoolEducation, educationYear, degreeLevel, isBachelorLevel: pengenal jenjang dan tahun.
 * - OPTION_CANDIDATES, degreeOptionFor: pilihan dropdown jenjang.
 * - LEVEL_RANK, highestCompletedEducation: pendidikan tertinggi yang selesai.
 * - *_RE (pertanyaan gelar), Direction, DIR_PATTERNS, CONNECTOR_RE, YearConstraint, parseYearConstraint, meets: batasan tahun pada pertanyaan.
 * - DegreeOutcome, targetDegreeRow, degreeQuestionOutcome: jawaban pertanyaan gelar.
 * - GpaFacts, formatGpaScale, formatGpaText, *GPA*_RE, statedScales, GpaPart, hasScaleAttr, isGpaQuestionText, splitGpaControls, gpaQuestionOutcome: IPK/GPA.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak diserahkan ke AI saja? Jawaban Yes/No tentang kelulusan harus benar secara fakta; AI cenderung menebak. Aturan di sini membandingkan tahun lulus dengan batas yang disebut pertanyaan, dan bila datanya tidak cukup, ia bertanya kepada pengguna.
 * 2. Bagaimana gelar yang masih berjalan diperlakukan? Tidak dianggap selesai. Pertanyaan "sudah selesai?" dijawab No; tahun lulus hanya dipakai sebagai perkiraan bila pertanyaannya memang tentang perkiraan ("expected").
 * 3. Kenapa IPK dua kolom dipecah? Beberapa portal (Dealls) memisahkan nilai dan skala dalam dua kolom berlabel sama. Mengisi kedua kolom dengan "3.79/4.00" membuat kolom skala menolak isian; `splitGpaControls` mengenali pasangan itu.
 * 4. Kenapa IPK tidak dikonversi bila skala kolom berbeda? Konversi diam-diam bisa menyesatkan; lebih aman bertanya kepada pengguna.
 */
// `matchOptionStrict(teks, daftarPilihan)` (option-match.ts): mengembalikan pilihan yang cocok persis menurut aturan ketat (huruf, spasi, aksen dinormalkan), atau null. Tidak ada kecocokan "mengandung".
import { matchOptionStrict } from './option-match.js'

/**
 * Fakta pendidikan untuk pertanyaan formulir yang membedakan "sudah lulus" dari "sedang berjalan": jenjang gelar,
 * pertanyaan "gelar pertama selesai sebelum/sesudah/pada/paling lambat tahun X", dan "pendidikan tertinggi yang
 * diselesaikan". Semuanya deterministik. Yang tidak bisa dijawab jujur dari data (tahun lulus kosong untuk gelar yang
 * masih berjalan, pertanyaan ambigu) dikembalikan sebagai `{ ask: true }`, bukan ditebak.
 */

// DegreeLevel: enam jenjang yang dikenali: SMA, diploma (associate), sarjana, sarjana terapan (D4), magister, doktor.
export type DegreeLevel = 'high_school' | 'associate' | 'bachelor' | 'applied_bachelor' | 'master' | 'doctor'

// HIGH_SCHOOL_DEGREE_RE: teks gelar setingkat SMA: "high school", "senior high", "secondary school", "sma", "smk", "sekolah menengah", "ged", "a-level(s)". HIGH_SCHOOL_INSTITUTION_RE (baris di bawah): nama institusi diawali SMA/SMAN/SMK/SMKN/SMAK, atau mengandung "high school". `\b` = batas kata.
const HIGH_SCHOOL_DEGREE_RE = /\b(?:high school|senior high|secondary school|sma|smk|sekolah menengah|ged|a-levels?)\b/i
const HIGH_SCHOOL_INSTITUTION_RE = /^(?:sman?|smkn?|smak)\b|\bhigh school\b/i  // pola nama institusi SMA (SMAN, SMKN, high school)

// isHighSchoolEducation: apakah satu baris pendidikan setingkat SMA. Benar bila kolom `degree` cocok dengan pola SMA, atau nama `institution` (dipangkas) cocok dengan pola institusi SMA. "MA" tidak dihitung karena bisa berarti Master of Arts. Parameter `r` bertipe `any` (baris tabel).
/**
 * Baris pendidikan setingkat SMA (kolom `degree` teks bebas, mis. "SMA/IPA", "High School Diploma", "SMK"), atau
 * institusi yang namanya diawali SMA/SMK/SMAN/SMKN. "MA" sengaja tidak dihitung: bisa berarti Master of Arts.
 */
export const isHighSchoolEducation = (r: any): boolean =>
  HIGH_SCHOOL_DEGREE_RE.test(String(r?.degree ?? '')) || HIGH_SCHOOL_INSTITUTION_RE.test(String(r?.institution ?? '').trim())  // degree atau institusi setingkat SMA

// educationYear: membaca tahun dari kolom `start_year`/`end_year`. Bilangan, atau string tepat empat digit, diterima bila bulat dan di antara 1900 dan 2100; selain itu 0 (artinya "tidak ada"). `NaN` dipakai sebagai nilai bukan angka sementara.
/** Tahun empat digit yang masuk akal dari kolom integer `start_year`/`end_year`, atau 0 bila tidak ada. */
export const educationYear = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{4}$/.test(v.trim()) ? Number(v) : NaN  // angka, atau string empat digit
  return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : 0  // bulat antara 1900 dan 2100; selain itu 0
}

// degreeLevel: menentukan jenjang dari teks gelar.
//
// Parameter: `raw` (nilai apa saja). Nilai kembali: `DegreeLevel` atau null (tidak dikenali, tidak ditebak). Langkah: huruf kecil; buang titik ("B.Sc." menjadi "bsc"); tanda `- _ / , ( )` menjadi spasi; rapatkan spasi; lalu periksa pola berurutan.
// Urutan pengecekan menentukan hasil: SMA, doktor, magister, sarjana terapan (D4), diploma, lalu sarjana. Jadi "D4" tidak pernah menjadi diploma, dan teks yang memuat "master" tidak jatuh ke sarjana.
/**
 * Jenjang dari teks gelar ("B.Sc.", "S1 Sistem Informasi", "D4 Teknik Informatika", "Master of Arts"). D4 (Diploma 4 atau
 * Sarjana Terapan) setara sarjana (terapan), bukan associate. Teks yang tidak dikenali menghasilkan null, tidak ditebak.
 */
export function degreeLevel(raw: unknown): DegreeLevel | null {
  const t = String(raw ?? '')  // teks gelar bersih
    .toLowerCase()  // huruf kecil
    .replace(/\./g, '')  // buang titik (S.Kom menjadi SKom)
    .replace(/[-_/,()]+/g, ' ')  // pemisah menjadi spasi
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi tepi
  if (!t) return null  // kosong: null
  if (/\b(?:high school|senior high|secondary school|sma|smk|sekolah menengah|ged)\b/.test(t)) return 'high_school'  // SMA atau setara
  if (/\b(?:phd|doctor\w*|doktor|s3|dphil|edd|dba)\b/.test(t)) return 'doctor'  // doktor
  if (/\b(?:msc|ms|ma|meng|mba|mtech|mkom|mt|mm|s2|magister|master\w*|postgraduate)\b/.test(t)) return 'master'  // magister
  if (/\b(?:d4|d iv|diploma 4|diploma iv|sarjana terapan|str|strkom|strt|strse|strak|applied bachelor\w*|bachelor of applied)\b/.test(t)) return 'applied_bachelor'  // sarjana terapan (D4); diuji sebelum sarjana
  if (/\b(?:d1|d2|d3|d iii|diploma 3|diploma iii|diploma|ahli madya|associate\w*|aas|vocational)\b/.test(t)) return 'associate'  // diploma atau associate
  if (/\b(?:bsc|bs|ba|beng|btech|bcom|bba|bfa|llb|skom|ssi|st|se|sh|spd|sarjana|s1|strata 1|bachelor\w*|undergrad\w*)\b/.test(t)) return 'bachelor'  // sarjana
  return null  // tidak dikenal: null
}

// isBachelorLevel: true bila jenjangnya sarjana atau sarjana terapan.
export const isBachelorLevel = (level: DegreeLevel | null): boolean => level === 'bachelor' || level === 'applied_bachelor'

// OPTION_CANDIDATES: untuk tiap jenjang, daftar teks pilihan dropdown yang mungkin ada di formulir (Greenhouse, Workable), dari yang paling spesifik. `Record<DegreeLevel, readonly string[]>` = kamus jenjang ke larik teks.
/** Pilihan dropdown (Greenhouse, Workable) per jenjang, dari yang paling spesifik. D4 tidak pernah menjadi Associate. */
const OPTION_CANDIDATES: Record<DegreeLevel, readonly string[]> = {
  bachelor: ["Bachelor's Degree", 'Bachelors', "Bachelor's", 'Bachelor', 'S1', 'Sarjana'],  // opsi untuk sarjana
  applied_bachelor: [  // opsi untuk sarjana terapan
    "Bachelor's Degree (Applied)",  // paling spesifik: sarjana terapan
    "Applied Bachelor's Degree",  // varian sarjana terapan
    'Applied Bachelor',  // varian singkat
    'D4',  // singkatan D4
    'Sarjana Terapan',  // istilah Indonesia
    "Bachelor's Degree",  // cadangan: sarjana biasa
    'Bachelors',  // cadangan
    "Bachelor's",  // cadangan
    'Bachelor',  // cadangan
  ],
  associate: ["Associate's Degree", 'Associates', 'Associate', 'Technical Diploma', 'Diploma', 'D3'],  // opsi untuk diploma atau associate
  master: ["Master's Degree", 'Masters', "Master's", 'Master', 'S2', 'Magister'],  // opsi untuk magister
  doctor: ['Doctor of Philosophy (Ph.D.)', 'Doctorate', 'PhD', 'S3', 'Doctor'],  // opsi untuk doktor
  high_school: ['High School', 'SMA', 'SMK', 'SMA/SMK'],  // opsi untuk SMA
}

// degreeOptionFor: memilih pilihan dropdown untuk satu gelar. Langkah: gelar atau daftar pilihan kosong = null; cocok ketat langsung dengan teks gelar = pilihan itu; selain itu tentukan jenjang dan coba kandidat per jenjang berurutan; tak ada yang cocok = null (kolom ditanyakan, bukan diisi pilihan lain).
/**
 * Pilihan dropdown untuk satu gelar: cocok persis dengan teks gelar, atau pilihan setara jenjangnya. Tidak ada kecocokan
 * (atau jenjang tak dikenal) menghasilkan null supaya kolom ditanyakan, tidak diisi pilihan lain.
 */
export function degreeOptionFor(degree: string, options: readonly string[]): string | null {
  if (!degree.trim() || options.length === 0) return null  // gelar atau pilihan kosong: null
  const direct = matchOptionStrict(degree, [...options])  // cocokkan langsung dengan teks gelar
  if (direct) return direct  // ketemu: pakai
  const level = degreeLevel(degree)  // jenjang gelar
  if (!level) return null  // tidak dikenal: null
  for (const cand of OPTION_CANDIDATES[level]) {  // coba kandidat jenjang secara berurutan
    const hit = matchOptionStrict(cand, [...options])  // cocokkan kandidat dengan pilihan formulir
    if (hit) return hit  // ketemu: pakai
  }
  return null  // tidak ada: null
}

// LEVEL_RANK: peringkat jenjang untuk mengurutkan: SMA 2, diploma 3, sarjana dan sarjana terapan 4, magister 5, doktor 6.
const LEVEL_RANK: Record<DegreeLevel, number> = { high_school: 2, associate: 3, bachelor: 4, applied_bachelor: 4, master: 5, doctor: 6 }

// highestCompletedEducation: baris pendidikan tertinggi yang SUDAH selesai. Hanya baris yang punya `institution` dan `is_current` bukan true. Urut menurun menurut peringkat jenjang (jenjang tak dikenal dihitung setara SMA), lalu `end_year` terbaru. Hasil: baris pertama atau null.
/** Baris pendidikan tertinggi yang SUDAH selesai (`is_current` bukan true). Gelar yang sedang berjalan tidak pernah dihitung. */
export function highestCompletedEducation(rows: readonly any[] | null | undefined): any | null {
  const done = (Array.isArray(rows) ? rows : []).filter((r) => r && String(r.institution ?? '').trim() && r.is_current !== true)  // baris yang punya institusi dan belum berlangsung
  done.sort((a, b) => {  // urutkan: jenjang tertinggi dulu
    const rank = (LEVEL_RANK[degreeLevel(b.degree) ?? 'high_school'] ?? 0) - (LEVEL_RANK[degreeLevel(a.degree) ?? 'high_school'] ?? 0)  // selisih peringkat jenjang (b dikurangi a)
    return rank || educationYear(b.end_year) - educationYear(a.end_year)  // jenjang sama: tahun lulus terbaru dulu
  })
  return done[0] ?? null  // pendidikan tertinggi, atau null
}

// ---- pertanyaan "gelar pertama selesai ..." ---------------------------------------------------------------------------

// DEGREE_COMPLETION_RE: pertanyaan Inggris tentang selesainya gelar pertama atau sarjana: "first (university) degree/bachelor/undergraduate ... completed/graduated" atau urutan kebalikannya ("completed ... first degree").
// `[^?]{0,80}` = paling banyak 80 karakter yang bukan tanda tanya, supaya tidak melompati kalimat lain.
const DEGREE_COMPLETION_RE =
  /\b(?:first(?: university)? degree|bachelor\w*|undergrad\w*)\b[^?]{0,80}\b(?:complet\w*|graduat\w*)\b|\b(?:complet\w*|graduat\w*|finish\w*)\b[^?]{0,60}\b(?:first(?: university)? degree|bachelor\w*|undergrad\w*)\b/i  // pola pertanyaan Inggris: gelar pertama atau sarjana selesai
// ID_DEGREE_COMPLETION_RE: bentuk Indonesia: "sudah/telah lulus/menyelesaikan/tamat ... S1/sarjana/kuliah/D4/perguruan tinggi" atau "lulus/tamat S1/sarjana/D4".
/** Bentuk Indonesia ("sudah lulus S1?"). Diuji pada label huruf kecil, bukan bentuk ternormalisasi yang membuang angka. */
const ID_DEGREE_COMPLETION_RE =
  /\b(?:sudah|telah)\s+(?:lulus|menyelesaikan|tamat)\b[^?]{0,40}\b(?:s1|sarjana|kuliah|d4|perguruan tinggi)\b|\b(?:lulus|tamat)\s+(?:s1|sarjana|d4)\b/i  // pola bentuk Indonesia
// YES_NO_QUESTION_RE: label diawali kata tanya ya/tidak ("have", "did", "are", "apakah", "sudah", "pernah", dst.).
/** Kolom teks hanya dijawab Yes/No bila labelnya memang pertanyaan ya/tidak. */
const YES_NO_QUESTION_RE = /^(?:have|has|did|do|does|are|is|were|was|apakah|sudah|pernah)\b/  // pola awal pertanyaan ya/tidak
// EXPECTED_RE: penanda pertanyaan tentang PERKIRAAN: "expected", "anticipated", "projected", "will be completed", "akan lulus", "diperkirakan", "estimasi", dst.
const EXPECTED_RE =
  /\b(?:expected|anticipated|projected|predicted|planned|scheduled|expect(?:ing)? to (?:complet\w*|graduat\w*|finish\w*)|will (?:be )?(?:complet\w*|graduat\w*|finish\w*)|to be (?:complet\w*|graduat\w*)|akan (?:lulus|selesai)|diperkirakan|estimasi)\b/i  // pola pertanyaan perkiraan (expected, anticipated)
// HIGHEST_EDUCATION_RE: pertanyaan tentang pendidikan tertinggi atau terakhir ("highest/latest/last ... education/degree", "pendidikan terakhir", "jenjang terakhir").
/** Pertanyaan yang jelas menanyakan pendidikan tertinggi atau terakhir. */
const HIGHEST_EDUCATION_RE = /\b(?:highest|latest|last)\b[^?]{0,40}\b(?:education|degree|qualification|schooling)\b|pendidikan terakhir|jenjang terakhir|tingkat pendidikan terakhir/i
// COMPLETED_EDUCATION_RE: bentuk longgar "degree obtained/completed/earned" dan kebalikannya. Dipakai hanya bila bukan pertanyaan "gelar pertama selesai".
/** Bentuk longgar ("degree obtained"): hanya dihitung bila bukan pertanyaan "gelar pertama/sarjana selesai ...". */
const COMPLETED_EDUCATION_RE =
  /\b(?:education|degree|qualification)(?: level)? (?:completed|obtained|attained|earned|achieved)\b|\b(?:completed|obtained|attained|earned|achieved) (?:education|degree|qualification)\b/i  // pola longgar "degree obtained/completed"

// Direction: arah batas tahun pada pertanyaan: `before` (sebelum), `after` (sesudah), `in` (pada), `by` (paling lambat).
type Direction = 'before' | 'after' | 'in' | 'by'
// DIR_PATTERNS: pasangan [arah, regex] yang dicocokkan dengan teks SEBELUM sebuah tahun (regex berakhir `$`). Urutan penting dan pencocokan pertama menang: `by` dicek lebih dulu agar "on or before" tidak jatuh ke `before`. Awalan opsional seperti "end of", "year", "tahun" boleh ada di antara kata arah dan angka tahun.
const DIR_PATTERNS: ReadonlyArray<readonly [Direction, RegExp]> = [
  ['by', /\b(?:on or before|no later than|not later than|by|until|hingga|paling lambat)\s+(?:(?:the )?end of |year |tahun )?$/],  // paling lambat tahun tertentu
  ['before', /\b(?:before|prior to|earlier than|sebelum)\s+(?:(?:the )?end of |year |tahun )?$/],  // sebelum tahun
  ['after', /\b(?:after|later than|following|sesudah|setelah)\s+(?:(?:the )?end of |year |tahun )?$/],  // sesudah tahun
  ['in', /\b(?:in|during|within|pada|di|tahun)\s+(?:(?:the )?year |tahun )?$/],  // pada tahun
]
// CONNECTOR_RE: teks sebelum tahun berakhir dengan koma, garis miring, atau kata sambung ("or", "and", "atau", "dan"): tahun itu satu daftar dengan tahun sebelumnya dan mewarisi arahnya ("before 2020, 2021 or 2022").
const CONNECTOR_RE = /(?:,|\/|\bor|\band|\batau|\bdan)\s*$/

// YearConstraint: batas tahun hasil penguraian: `direction` dan daftar `years`.
export interface YearConstraint {
  direction: Direction  // arah batas
  years: number[]  // daftar tahun
}

// parseYearConstraint: menguraikan batas tahun dari label pertanyaan.
//
// Parameter: `label`. Nilai kembali: `YearConstraint`, `'ambiguous'` (rentang "between A and B" atau arah campur), atau null (tidak ada tahun).
// Langkah: untuk tiap tahun 19xx atau 20xx di label, ambil 40 karakter sebelumnya dan cari arah dengan `DIR_PATTERNS` (atau warisi arah sebelumnya bila ada penyambung); tanpa tahun = null; label berisi "between/antara/from ... to" = ambigu; semua arah sama = satu batasan (bawaan `in` bila tak ada arah); selain itu ambigu.
/** Satu batasan tahun dari label, atau `'ambiguous'` (rentang "between A and B", arah campur), atau null (tanpa tahun). */
export function parseYearConstraint(label: string): YearConstraint | 'ambiguous' | null {
  const text = label.toLowerCase()  // label huruf kecil
  const found: Array<{ year: number; dir: Direction | null }> = []  // tahun yang ditemukan beserta arahnya
  for (const m of text.matchAll(/\b(?:19|20)\d{2}\b/g)) {  // tiap tahun 1900 sampai 2099
    const pre = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)  // teks 40 karakter sebelum tahun
    let dir: Direction | null = null  // arah belum diketahui
    for (const [d, re] of DIR_PATTERNS) {  // cocokkan pola arah
      if (re.test(pre)) {  // pola cocok
        dir = d  // catat arah
        break  // berhenti di pola pertama yang cocok
      }
    }
    if (!dir && found.length > 0 && CONNECTOR_RE.test(pre)) dir = found[found.length - 1].dir  // tanpa arah sendiri tetapi tersambung koma atau "atau": ikut arah tahun sebelumnya
    found.push({ year: Number(m[0]), dir })  // simpan tahun dan arahnya
  }
  if (found.length === 0) return null  // tanpa tahun: null
  if (/\bbetween\b|\bantara\b|\bfrom\b[^?]{0,20}\bto\b/.test(text)) return 'ambiguous'  // rentang "between" atau "from ... to": ambigu
  const dirs = new Set(found.map((f) => f.dir))  // himpunan arah yang ada
  const years = [...new Set(found.map((f) => f.year))]  // tahun unik
  if (dirs.size === 1) return { direction: (found[0].dir ?? 'in') as Direction, years }  // satu arah saja: batasan jelas
  return 'ambiguous'  // arah campur: ambigu
}

// meets: apakah tahun lulus `actualYear` memenuhi batasan. `in`: tahun termasuk daftar. Arah lain hanya bila tepat satu tahun (kalau tidak null = tidak bisa diputuskan): `before` = lebih kecil, `after` = lebih besar, `by` = lebih kecil atau sama.
const meets = (actualYear: number, c: YearConstraint): boolean | null => {
  if (c.direction === 'in') return c.years.includes(actualYear)  // "in": tahun termasuk dalam daftar
  if (c.years.length !== 1) return null  // arah lain butuh tepat satu tahun
  const y = c.years[0]  // tahun batas
  if (c.direction === 'before') return actualYear < y  // sebelum: lebih kecil
  if (c.direction === 'after') return actualYear > y  // sesudah: lebih besar
  return actualYear <= y  // paling lambat: lebih kecil atau sama
}

// DegreeOutcome: tiga hasil: `{ answer }` (jawaban pasti), `{ ask: true }` (tanyakan pengguna), atau null (bukan pertanyaan jenis ini). Dipakai juga oleh fungsi IPK.
export type DegreeOutcome = { answer: string } | { ask: true } | null

// targetDegreeRow: baris gelar yang dimaksud pertanyaan. Hanya baris kuliah (punya institusi dan bukan SMA), diurutkan menurut `start_year` terkecil (tanpa tahun dianggap 9999). Kata "first" = baris paling awal; selain itu baris jenjang sarjana pertama; bila tidak ada, null (tidak ditebak).
/** Baris gelar yang dimaksud pertanyaan: "first degree" = mulai paling awal; "bachelor"/"undergrad" = baris jenjang sarjana. */
function targetDegreeRow(rows: readonly any[], label: string): any | null {
  const uni = rows.filter((r) => r && String(r.institution ?? '').trim() && !isHighSchoolEducation(r))  // hanya baris kuliah (punya institusi dan bukan SMA)
  if (uni.length === 0) return null  // tidak ada: null
  const byStart = [...uni].sort((a, b) => (educationYear(a.start_year) || 9999) - (educationYear(b.start_year) || 9999))  // urutkan menurut tahun mulai (tanpa tahun di belakang)
  if (/\bfirst\b/.test(label)) return byStart[0]  // "first": yang mulai paling awal
  const bachelors = byStart.filter((r) => isBachelorLevel(degreeLevel(r.degree)))  // baris jenjang sarjana
  if (bachelors.length > 0) return bachelors[0]  // ada: yang pertama
  // Satu-satunya baris kuliah tanpa jenjang yang terbaca bisa saja bukan sarjana: tidak ditebak.
  return null
}

// Langkah tambahan `degreeQuestionOutcome` (di bawah komentar asli ini): (1) pertanyaan pendidikan tertinggi dijawab dari `highestCompletedEducation` (kolom teks: nama gelar; dropdown: pilihan jenjang yang cocok, atau tanya bila tidak ada); (2) pertanyaan kelulusan hanya diproses untuk kolom pilihan, radio, atau teks;
// kolom teks hanya bila labelnya pertanyaan ya/tidak; kolom pilihan hanya bila pilihannya Yes dan No; (3) baris gelar target dicari, lalu batas tahun diuraikan, dan jawaban Yes/No dihitung atau `{ ask: true }`.
/**
 * Jawaban deterministik untuk pertanyaan pendidikan yang membedakan selesai dari berjalan. `null` berarti bukan pertanyaan
 * jenis ini (pemanggil memakai jalur lain). `{ ask: true }` berarti jawabannya tidak bisa dipastikan dari data: kolom
 * menjadi pertanyaan untuk pengguna dan tidak diserahkan ke model.
 *
 * Aturan "gelar pertama selesai ...":
 *   - Tahun lulus hanya dari `end_year`. Gelar yang masih berjalan tanpa `end_year` tidak ditebak (bukan mulai + 4): ditanyakan.
 *   - Gelar selesai: bandingkan `end_year` dengan arah pertanyaan (sebelum, sesudah, pada, paling lambat).
 *   - Gelar berjalan, pertanyaan berbunyi "expected/akan": `end_year` dipakai sebagai perkiraan lulus.
 *   - Gelar berjalan, pertanyaan berbunyi "selesai/completed": belum selesai, jadi "sebelum" dan "pada" tahun itu = No;
 *     "paling lambat" tahun setelah perkiraan lulus tidak pasti (hanya perkiraan), ditanyakan.
 *   - Pertanyaan "pendidikan tertinggi yang diselesaikan": baris selesai terakhir, bukan gelar yang berjalan.
 */
export function degreeQuestionOutcome(args: {
  kind: string  // jenis kolom
  label: string  // label pertanyaan
  options: readonly string[]  // pilihan kolom
  rows: readonly any[] | null | undefined  // baris tabel `education` pengguna
}): DegreeOutcome {  // hasil: jawaban, tanya pengguna, atau null
  const rows = Array.isArray(args.rows) ? args.rows : []  // baris pendidikan (larik)
  const label = args.label.toLowerCase()  // label huruf kecil
  // `normalized`: label tanpa aksen dan tanda baca, huruf kecil, hanya huruf a-z dan spasi (regex mengganti selain itu dengan spasi), untuk pencocokan pola Inggris. Label asli (`label`) dipertahankan untuk pola yang membutuhkan angka tahun.
  const normalized = label.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()

  // Cabang pertanyaan pendidikan tertinggi (select, radio, atau text): bila tidak ada baris selesai, tanya pengguna.
  if ((args.kind === 'select' || args.kind === 'radio' || args.kind === 'text') && (HIGHEST_EDUCATION_RE.test(normalized) || (COMPLETED_EDUCATION_RE.test(normalized) && !DEGREE_COMPLETION_RE.test(normalized)))) {
    const row = highestCompletedEducation(rows)  // baris pendidikan tertinggi yang sudah selesai
    if (!row) return { ask: true }  // tidak ada: tanya pengguna
    const degree = String(row.degree ?? '').trim()  // teks gelar
    if (args.kind === 'text') return degree ? { answer: degree } : { ask: true }  // kolom teks: jawab dengan teks gelar, atau tanya
    const option = degreeOptionFor(degree, args.options)  // kolom pilihan: cari pilihan yang cocok
    return option ? { answer: option } : { ask: true }  // ada: jawab; tidak ada: tanya
  }

  // Cabang pertanyaan kelulusan gelar: kolom teks ikut ditangani; hasilnya Yes/No atau tanya pengguna.
  // STATUS UAT-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-degree.test.ts) | E2E BELUM
  // Kolom teks (Dealls) ikut ditangani: dulu hanya select/radio, sehingga "Have you completed your Bachelor Degree?" berupa
  // isian teks jatuh ke model dan terkirim "Yes" padahal gelar masih berjalan.
  const isText = args.kind === 'text' || args.kind === 'textarea'
  if (args.kind !== 'select' && args.kind !== 'radio' && !isText) return null  // bukan kolom pilihan atau teks: null
  if (!DEGREE_COMPLETION_RE.test(normalized) && !ID_DEGREE_COMPLETION_RE.test(label)) return null
  // Kolom teks yang bukan pertanyaan ya/tidak ("kapan lulus?", "hasil gelar atau perkiraan bila belum lulus"): bukan urusan
  // fungsi ini; jalur lain (IPK, fakta, model berbekal tabel education) yang menjawab.
  // Kolom teks yang bukan pertanyaan ya/tidak ("kapan lulus?") bukan urusan fungsi ini.
  if (isText && !YES_NO_QUESTION_RE.test(normalized)) return null

  // Kolom pilihan harus memuat Yes dan No (cocok ketat); kolom teks atau tanpa pilihan dianggap ya/tidak. Bila bukan, bukan urusan fungsi ini.
  const yesNo = isText || args.options.length === 0 || (matchOptionStrict('Yes', [...args.options]) !== null && matchOptionStrict('No', [...args.options]) !== null)
  if (!yesNo) return null  // bukan kolom ya/tidak: null
  const say = (v: 'Yes' | 'No') => ({ answer: v })  // pembantu jawaban Yes atau No

  const row = targetDegreeRow(rows, normalized)  // baris gelar yang dimaksud pertanyaan
  if (!row) return { ask: true }  // tidak ada: tanya pengguna
  const ongoing = row.is_current === true  // gelar masih berjalan
  const endYear = educationYear(row.end_year)  // tahun lulus (0 bila tidak ada)
  // `constraint`: hasil `parseYearConstraint` pada label asli (huruf kecil), agar angka tahun terbaca.
  const constraint = parseYearConstraint(label)

  // Rentang atau arah campur: tidak ada jawaban jujur, tanya pengguna. Tanpa tahun di label (`null`): "sudah selesai?" dijawab dari status baris: berjalan = No, selesai dengan tahun lulus = Yes, selain itu tanya.
  if (constraint === 'ambiguous') return { ask: true }
  if (constraint === null) {  // label tanpa tahun
    // Tanpa tahun: "sudah selesai?" dijawab dari status baris.
    if (ongoing) return say('No')
    return endYear ? say('Yes') : { ask: true }  // punya tahun lulus: Yes; tidak: tanya
  }
  // Label menyebut tahun tetapi data tidak punya tahun lulus: tidak ditebak.
  if (!endYear) return { ask: true }

  // Bila gelar sudah selesai, atau pertanyaannya tentang perkiraan, bandingkan `end_year` dengan batas tahun; hasil tak pasti (`null`) = tanya pengguna.
  const expected = EXPECTED_RE.test(label)
  if (!ongoing || expected) {  // gelar sudah selesai, atau pertanyaan tentang perkiraan
    const ok = meets(endYear, constraint)  // bandingkan tahun lulus dengan batas
    return ok === null ? { ask: true } : say(ok ? 'Yes' : 'No')  // tidak pasti: tanya; selain itu Yes atau No
  }
  // Gelar masih berjalan ditanya "sudah selesai": `in` = No; `before` = No bila tahun batas tidak melewati perkiraan lulus, selain itu tanya; `by` = No bila batas sebelum perkiraan lulus, selain itu tanya; `after` = tanya.
  // Gelar berjalan ditanya sebagai "sudah selesai".
  const y = constraint.years[0]  // tahun batas
  if (constraint.direction === 'in') return say('No')  // "in": No
  if (constraint.direction === 'before') return y <= endYear ? say('No') : { ask: true }  // "before": No bila batas tidak melewati perkiraan lulus; selain itu tanya
  if (constraint.direction === 'by') return y < endYear ? say('No') : { ask: true }  // "by": No bila batas sebelum perkiraan lulus; selain itu tanya
  return { ask: true }  // lainnya: tanya
}

// ---- IPK / GPA ------------------------------------------------------------------------------------------------------

// GpaFacts: fakta IPK: nilai teks apa adanya, skala (4 bila `max_gpa` kosong), dan `ongoing` (IPK gelar yang masih berjalan, nilainya sementara).
export interface GpaFacts {
  /** Nilai IPK apa adanya dari profil ("3.79"). */
  value: string
  /** Skala nilai tersimpan (4 bila `max_gpa` kosong). */
  scale: number
  /** Gelar yang IPK-nya diambil masih berjalan: nilainya sementara, bukan akhir. */
  ongoing: boolean
}

// formatGpaScale: skala untuk teks: skala sampai 10 ditulis dua desimal ("4.00"), skala lebih besar ditulis bulat ("100"). `toFixed(2)` membulatkan ke dua angka desimal.
/** Skala untuk teks: "4.00" untuk skala kecil, bilangan bulat apa adanya untuk skala besar ("100"). */
export const formatGpaScale = (scale: number): string => (scale <= 10 ? scale.toFixed(2) : String(scale))

// formatGpaText: gabungan nilai dan skala, misalnya "3.79/4.00". `Pick<...>` memilih hanya properti `value` dan `scale` dari `GpaFacts`.
/** Bentuk teks polos "3.79/4.00". */
export const formatGpaText = (g: Pick<GpaFacts, 'value' | 'scale'>): string => `${g.value}/${formatGpaScale(g.scale)}`

// GPA_QUESTION_RE: label tentang IPK: "degree result" (dengan "university" opsional), "gpa score", "gpa", atau "ipk". Pertanyaan IPK SMA dikecualikan di tempat pemakaian.
/** Label yang menanyakan IPK/GPA atau hasil gelar universitas (bukan IPK SMA). */
const GPA_QUESTION_RE = /\b(?:university )?degree result\b|\bgpa score\b|\b(?:gpa|ipk)\b/
// FINAL_GPA_RE: label yang menuntut nilai AKHIR ("final", "graduation", "ipk akhir", "nilai akhir", "upon graduation"). INTERIM_OK_RE (baris di bawah): label yang menerima nilai sementara atau perkiraan ("current", "sementara", "expected", "interim", dst.); bila ada, tuntutan nilai akhir tidak berlaku.
/** Label yang menuntut nilai AKHIR. Tidak berlaku bila label juga menerima nilai sementara atau perkiraan. */
const FINAL_GPA_RE = /\b(?:final|graduat\w*|ipk akhir|ipk lulus|nilai akhir|upon graduation|at graduation)\b/
const INTERIM_OK_RE =  // pola nilai sementara atau perkiraan yang diterima
  /\b(?:current|currently|sementara|saat ini|so far|to date|expected|predicted|anticipated|estimat\w*|interim|ongoing|not yet graduated|yet to graduate|belum lulus)\b/  // lanjutan pola nilai sementara

// statedScales: skala yang disebut label, placeholder, atau teks bantuan kolom. Dua regex mencari: tanda "/", "out of", "dari", "skala", "scale of", "max", atau rentang "0-4"/"0 to 4" diikuti angka; dan angka diikuti "scale"/"skala" ("4-point scale", "4.0 scale"). Koma desimal diubah titik. Hasil: larik angka positif.
/** Skala yang disebut kolom ("/4", "out of 100", "skala 5", "4.0 scale", "0-4"). */
function statedScales(context: string): number[] {
  const text = context.toLowerCase()  // konteks huruf kecil
  const out: number[] = []  // skala yang ditemukan
  const num = (raw: string): number => Number(raw.replace(',', '.'))  // pembantu: teks angka menjadi bilangan (koma menjadi titik)
  for (const m of text.matchAll(/(?:\/|\bout of\b|\bdari\b|\bskala\b|\bscale(?: of)?\b|\bmax(?:imum)?(?: of)?\b|\b0(?:[.,]0+)?\s*(?:-|–|to|sampai|s\.?d\.?)\s*)\s*(\d+(?:[.,]\d+)?)/g)) out.push(num(m[1]))  // skala setelah tanda "/", "out of", "dari", "skala", atau rentang "0-4"
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:-?point\s+)?(?:scale|skala)\b/g)) out.push(num(m[1]))  // skala dengan kata "scale" atau "skala" sesudah angka
  return out.filter((n) => Number.isFinite(n) && n > 0)  // hanya bilangan terbatas dan lebih dari 0
}

// GpaPart: bagian IPK bila halaman memecahnya jadi dua kolom: `value` (nilai) atau `scale` (skala).
/** Bagian IPK pada halaman yang memecahnya jadi dua kolom ("[3.90] / [4.00]"): kolom nilai dan kolom skala. */
export type GpaPart = 'value' | 'scale'

// GPA_SCALE_ATTR_RE: atribut id atau name berakhiran penanda skala (max, maximum, scale, skala, out_of) setelah pemisah. GPA_SCALE_PLACEHOLDER_RE: placeholder skala umum ("4", "4.0", "4.00", "5", "10", "100"). GPA_SAMPLE_PLACEHOLDER_RE: placeholder contoh nilai ("3.90").
/** Akhiran id/name kolom skala setelah camelCase dipecah: `..._answer_max`, `gpaScale`, `gpa-out-of`. */
const GPA_SCALE_ATTR_RE = /(?:^|[_\-.\[\]\s])(?:max|maximum|scale|skala|out_?of)$/
/** Placeholder skala IPK yang umum: "4", "4.0", "4.00", "5", "10", "100". */
const GPA_SCALE_PLACEHOLDER_RE = /^(?:4|5|10|100)(?:[.,]0+)?$/
/** Placeholder contoh nilai IPK ("3.90"). */
const GPA_SAMPLE_PLACEHOLDER_RE = /^\d{1,3}(?:[.,]\d+)?$/

// hasScaleAttr: apakah id atau name kolom menandakan kolom skala. Huruf kapital di tengah kata dipecah dengan garis bawah ("gpaScale" menjadi "gpa_scale") lalu huruf kecil, kemudian dicocokkan dengan `GPA_SCALE_ATTR_RE`.
const hasScaleAttr = (c: { elementId?: string; name?: string }): boolean =>
  [c.elementId, c.name].some((raw) => {  // periksa id dan name kolom
    const attr = String(raw ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().trim()  // pecah camelCase, huruf kecil, buang spasi tepi
    return attr !== '' && GPA_SCALE_ATTR_RE.test(attr)  // tidak kosong dan cocok akhiran skala
  })

// isGpaQuestionText: apakah label termasuk pertanyaan IPK perguruan tinggi (bukan SMA): label dinormalkan (tanpa aksen dan tanda baca, huruf kecil) lalu cocok dengan `GPA_QUESTION_RE` dan tidak menyebut high school, sma, atau smk.
const isGpaQuestionText = (question: string): boolean => {
  const normalized = question.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()  // label dinormalkan: tanpa aksen dan tanda baca
  return GPA_QUESTION_RE.test(normalized) && !/\bhigh school\b|\bsma\b|\bsmk\b/.test(normalized)  // cocok pola IPK dan bukan IPK SMA
}

// splitGpaControls: memecah pertanyaan IPK yang tampil sebagai dua kolom teks (keterangan lengkap ada di komentar asli di bawah penanda).
//
// Parameter: `controls` (daftar kontrol formulir). Nilai kembali: `Map` id kontrol ke 'value' atau 'scale'.
// Langkah: kelompokkan kolom teks berlabel IPK menurut label (huruf kecil, spasi dirapatkan); hanya kelompok berisi tepat dua kolom yang diproses; kolom skala = yang atributnya berakhiran penanda skala (bila tepat satu), atau (tanpa penanda atribut) yang berplaceholder skala umum sementara saudaranya berplaceholder contoh nilai; selain itu dilewati.
// STATUS UAT-018: SELESAI | unit+integrasi LOLOS (tests/extension-planner-gpa.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (Dealls BCA Digital IT QA Internship 09.25 WIB: IPK 3.79/4.00 dan tanggal lahir terisi, Dealls "Terdaftar", bukti vault 51) | BEKU: jangan ubah
/**
 * Mengenali pertanyaan IPK yang dipecah jadi dua kolom teks (Dealls: `preScreeningQuestions_1_answer_value` dan
 * `..._answer_max`, keduanya berlabel sama). Dulu kedua kolom mendapat "3.79/4.00", dan kolom skala menolaknya
 * ("Please input in numbers/decimals only."). Hanya pasangan persis dua kolom teks berlabel IPK yang sama yang dipecah:
 *   1. kolom yang id atau name-nya berakhiran max/scale/skala/out of = kolom skala, saudaranya = kolom nilai;
 *   2. tanpa penanda itu: kolom berplaceholder skala umum (4, 4.00, 5, 10, 100) sementara saudaranya berplaceholder contoh nilai.
 * Selain itu tidak dipecah (perilaku lama).
 */
export function splitGpaControls(
  controls: ReadonlyArray<{ controlId: string; kind: string; question: string; elementId?: string; name?: string; placeholder?: string }>  // kolom teks halaman beserta pertanyaannya
): Map<string, GpaPart> {  // hasil: peta id kontrol ke bagian (nilai atau skala)
  const groups = new Map<string, typeof controls[number][]>()  // kelompok kolom menurut pertanyaan
  for (const c of controls) {  // tiap kolom
    if (c.kind !== 'text' || !isGpaQuestionText(c.question)) continue  // hanya kolom teks dengan pertanyaan IPK
    const key = c.question.toLowerCase().replace(/\s+/g, ' ').trim()  // kunci kelompok: pertanyaan dirapikan
    groups.set(key, [...(groups.get(key) ?? []), c])  // tambahkan ke kelompok
  }
  const parts = new Map<string, GpaPart>()  // hasil: peta id kontrol ke bagian
  for (const group of groups.values()) {  // tiap kelompok
    if (group.length !== 2) continue  // hanya kelompok berisi dua kolom
    const byAttr = group.filter(hasScaleAttr)  // kolom yang atributnya menandakan skala
    const placeholder = (c: (typeof group)[number]) => String(c.placeholder ?? '').trim()  // pembantu: placeholder bersih
    const byPlaceholder = group.filter((c) => GPA_SCALE_PLACEHOLDER_RE.test(placeholder(c)))  // kolom yang placeholder-nya berupa skala umum
    let scale: (typeof group)[number] | undefined  // kolom skala yang terpilih
    if (byAttr.length === 1) scale = byAttr[0]  // tepat satu cocok atribut: itu skala
    else if (byAttr.length === 0 && byPlaceholder.length === 1) {  // tanpa cocok atribut, tepat satu cocok placeholder
      const sibling = group.find((c) => c !== byPlaceholder[0])!  // kolom pasangannya
      if (GPA_SAMPLE_PLACEHOLDER_RE.test(placeholder(sibling))) scale = byPlaceholder[0]  // pasangan berplaceholder contoh nilai: yang satunya skala
    }
    if (!scale) continue  // tidak bisa dipastikan: lewati kelompok
    for (const c of group) parts.set(c.controlId, c === scale ? 'scale' : 'value')  // tandai tiap kolom: skala atau nilai
  }
  return parts  // kembalikan peta
}

// Langkah `gpaQuestionOutcome` (di bawah komentar asli ini): (1) hanya kolom teks atau textarea yang berlabel IPK (bukan SMA); (2) tanpa IPK di profil = tanya; (3) kolom menuntut nilai akhir tetapi gelar berjalan dan label tidak menerima nilai sementara = tanya;
// (4) skala yang disebut kolom berbeda dari skala tersimpan (toleransi 1e-9, yaitu 0,000000001, untuk bilangan desimal) = tanya; (5) kolom hasil pemecahan mendapat nilai saja atau skala saja; (6) kolom angka mendapat nilai saja, kolom teks mendapat "nilai/skala".
/**
 * Jawaban deterministik untuk kolom IPK/GPA. `null` = bukan kolom IPK. `{ ask: true }` = tidak bisa dijawab jujur:
 * tanpa IPK di profil, skala kolom berbeda dari skala tersimpan (tidak dikonversi diam-diam), atau kolom menuntut nilai
 * akhir sedangkan gelarnya masih berjalan.
 *   - kolom angka (`type=number`, `inputmode` numerik): hanya nilainya ("3.79");
 *   - kolom teks: "3.79/4.00";
 *   - kolom hasil pemecahan `splitGpaControls` (`part`): kolom nilai hanya "3.79", kolom skala hanya "4.00".
 */
export function gpaQuestionOutcome(args: {
  kind: string  // jenis kolom
  inputType: string  // tipe input HTML
  inputMode?: string  // mode input HTML
  /** Bagian IPK bila halaman memecahnya jadi dua kolom (lihat `splitGpaControls`). */
  part?: GpaPart
  /** Label pertanyaan (huruf biasa). */
  label: string
  /** Label, placeholder, dan teks bantuan kolom: tempat skala bisa disebut. */
  context: string
  gpa: GpaFacts | null  // fakta IPK dari profil, atau null
}): DegreeOutcome {  // hasil: jawaban, tanya pengguna, atau null
  if (args.kind !== 'text' && args.kind !== 'textarea') return null  // hanya kolom teks atau textarea
  // `normalized`: label tanpa aksen dan tanda baca, huruf kecil, hanya huruf a-z dan spasi (sama dengan fungsi di atas).
  const normalized = args.label.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!GPA_QUESTION_RE.test(normalized) || /\bhigh school\b|\bsma\b|\bsmk\b/.test(normalized)) return null  // bukan pertanyaan IPK kuliah: null
  const gpa = args.gpa  // fakta IPK
  // Tanpa IPK di profil: tanya pengguna (tidak diisi tebakan).
  if (!gpa) return { ask: true }
  if (gpa.ongoing && FINAL_GPA_RE.test(normalized) && !INTERIM_OK_RE.test(normalized)) return { ask: true }  // IPK sementara tetapi label menuntut nilai akhir: tanya
  const scales = statedScales(args.context)  // skala yang disebut kolom
  // Bila kolom menyebut skala yang berbeda dari skala tersimpan, tidak dikonversi diam-diam: tanya pengguna. `Math.abs(s - gpa.scale) > 1e-9` membandingkan dua bilangan desimal dengan toleransi kecil.
  if (scales.some((s) => Math.abs(s - gpa.scale) > 1e-9)) return { ask: true }  // skala berbeda dari yang tersimpan: tanya
  // STATUS UAT-018: SELESAI | unit+integrasi LOLOS (tests/extension-planner-gpa.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (Dealls BCA Digital IT QA Internship 09.25 WIB: IPK 3.79/4.00 dan tanggal lahir terisi, Dealls "Terdaftar", bukti vault 51) | BEKU: jangan ubah
  if (args.part === 'scale') return { answer: formatGpaScale(gpa.scale) }  // kolom skala: jawab skala
  if (args.part === 'value') return { answer: gpa.value }  // kolom nilai: jawab nilai
  // Kolom angka (`type=number` atau `inputmode` decimal atau numeric) hanya menerima nilai ("3.79"); kolom teks biasa menerima bentuk "3.79/4.00".
  const numeric = args.inputType === 'number' || args.inputMode === 'decimal' || args.inputMode === 'numeric'  // kolom angka hanya menerima nilai
  return { answer: numeric ? gpa.value : formatGpaText(gpa) }  // angka: nilai; teks: "nilai/skala"
}
