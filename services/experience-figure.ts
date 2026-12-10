/**
 * experience-figure.ts: menjaga agar SATU angka lama pengalaman dipakai di seluruh teks lamaran, dan menandai teks yang menyebut angka lain.
 *
 * PERAN FILE
 * Satu lamaran bisa memuat angka pengalaman di tiga tempat: surat, jawaban formulir yang ditulis AI, dan kolom isian berbasis aturan. Bila angkanya berbeda-beda ("16 months", "about 3 years", "3"), lamaran tampak tidak jujur. File ini punya dua tugas. (1) Menentukan angka resmi dari isian pengguna (`resolveDeclaredYears`, `parseDeclaredYears`) dan membuat kalimat aturan prompt yang melarang angka lain (`experienceFigureRule`). (2) Memeriksa teks keluaran AI: `extractExperienceClaims` mencari durasi yang menempel pada kata "experience" atau "pengalaman", dan `findExperienceMismatches` menandai yang nilainya berbeda dari angka resmi. Fungsinya murni: tanpa impor, tanpa jaringan, tanpa database.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: services/ai-pipeline.service.ts (prompt surat dan jawaban, lalu pemeriksaan hasil), services/approval-answers.service.ts (angka resmi dan catatan peringatan pada kartu persetujuan), services/approval-regenerate.service.ts (surat dibuat ulang).
 * - Edge Function (Deno): applify-smart-job-applications/supabase/functions/generate-application/index.ts, _shared/experience-facts.ts (`resolveDeclaredYears`), dan _shared/letter-claims.ts (`findExperienceMismatches`).
 * - Berkas ini tidak memanggil file lain.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/experience-figure.ts   (sumber kebenaran)
 *   2. applify-smart-job-applications/supabase/functions/_shared/experience-figure.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Node, Railway) dan Edge Function (Deno, server Supabase) dideploy sebagai dua proyek terpisah dan tidak bisa saling mengimpor berkas. Berkasnya sengaja tanpa impor dan tanpa API khusus Deno, Node, atau browser, supaya salinan yang sama persis jalan di semuanya. Tes backend/tests/experience-figure.test.ts ('salinan experience-figure.ts di Edge Function ... identik dengan backend') membandingkan keduanya; beda satu karakter membuat tes gagal. Ubah di backend lalu salin.
 *
 * ANALOGI LARAVEL
 * Mirip kombinasi Form Request (menormalkan dan memvalidasi isian "tahun pengalaman" menjadi satu nilai resmi) dan sebuah validator teks yang memeriksa keluaran AI memakai regex, lalu mengembalikan daftar pelanggaran untuk ditampilkan sebagai peringatan.
 *
 * DAFTAR ISI
 * - ExperienceClaim, DeclaredYears: tipe hasil.
 * - parseDeclaredYears, resolveDeclaredYears: menentukan angka resmi.
 * - yearsLabelEn, yearsLabelId, experienceFigureRule: label dan aturan prompt.
 * - WORD_NUMBERS, NUMBER_ALT, DURATION_RE, YEAR_UNIT: pengenal durasi di teks.
 * - EXPERIENCE_WORD, EDUCATION_WORD, ROLE_AFTER, ROLE_BEFORE: penyaring konteks kalimat.
 * - rawDurations, mergeYearMonth, sentenceWindow: pembantu pemindai.
 * - extractExperienceClaims, findExperienceMismatches, experienceMismatchNote: pemeriksa teks dan catatan untuk pengguna.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa angkanya diambil dari isian pengguna dan bukan dihitung dari riwayat kerja? Pada kasus nyata (3 Desember 2026) hitungan otomatis menghasilkan 16 bulan padahal pengguna menyatakan 3 tahun. Keputusan produknya: angka yang diisi pengguna adalah satu-satunya angka. Urutannya: nilai positif di Pengaturan Otomasi menang, lalu `profiles.experience_years`.
 * 2. Kenapa "4 tahun kuliah" tidak dihitung sebagai pengalaman? Durasi hanya dihitung bila kalimat di sekitarnya menyebut kata pengalaman (`EXPERIENCE_WORD`) dan tidak menyebut kata pendidikan (`EDUCATION_WORD`).
 * 3. Kenapa "6-month internship" diabaikan? Itu lama satu peran, bukan total pengalaman. `ROLE_AFTER` dan `ROLE_BEFORE` melewati durasi yang menempel pada kata magang, kontrak, proyek, dan sejenisnya.
 * 4. Apa yang terjadi bila angka pengguna 0? Nol adalah nilai bawaan kolom, bukan jawaban pengguna, jadi `parseDeclaredYears` mengembalikan `null` dan tidak ada angka resmi.
 */

/**
 * Satu angka lama pengalaman untuk semua teks lamaran: surat, jawaban AI, dan jawaban aturan.
 *
 * Temuan production 3 Desember 2026 (persetujuan Dealls "QA Engineer [Internship for maternity leave]", PT Artra Intra
 * Teknologi): surat menulis "16 months (1 year 4 months) of technical experience" (hasil hitung peran teknis di Edge
 * Function), jawaban AI menulis "about 3 years of experience", dan kolom aturan menulis "3" (profiles.experience_years).
 * Tiga angka untuk satu orang dalam satu lamaran. Hans memastikan angka yang benar adalah 3 tahun.
 *
 * Aturan sekarang: angka yang diisi pengguna adalah satu-satunya angka. Urutannya sama dengan jawaban formulir yang
 * sudah ada: nilai positif di Pengaturan Otomasi menang, lalu profiles.experience_years. Prompt diberi angka itu dan
 * dilarang menulis angka lain, dan teks jadi diperiksa di sini: durasi yang menempel pada kata "experience" atau
 * "pengalaman" dan nilainya berbeda dari angka profil ditandai.
 *
 * Fungsi murni, tanpa impor dan tanpa API Deno, Node, atau browser. Berkas ini disalin byte demi byte ke
 * applify-smart-job-applications/supabase/functions/_shared/experience-figure.ts (Edge Function generate-application,
 * Deno). Ubah di sini lalu salin; tests/experience-figure.test.ts memeriksa keduanya identik.
 */

/**
 * ExperienceClaim: satu klaim durasi pengalaman yang ditemukan di teks.
 *
 *   - text: potongan teks asli, mis. "16 months" atau "1 year 4 months".
 *   - months: nilainya dalam bulan (tahun dikali 12).
 *   - index: posisi awal potongan itu di teks.
 */
export interface ExperienceClaim {
  /** Teks seperti di naskah, mis. "16 months" atau "1 year 4 months". */
  text: string
  // Lama klaim dalam bulan (tahun sudah dikali 12), supaya klaim "1 tahun" dan "12 bulan" bisa dibandingkan.
  months: number
  // Posisi karakter awal klaim di teks; dipakai pemanggil untuk menunjuk letak klaim.
  index: number
}

/**
 * DeclaredYears: angka tahun resmi beserta asalnya. `source` bertipe gabungan literal 'settings' | 'profile' (hanya dua nilai itu yang sah): dari Pengaturan Otomasi atau dari kolom profil.
 */
export interface DeclaredYears {
  // Jumlah tahun yang dinyatakan pengguna (sudah diubah ke angka).
  years: number
  // Asal angka: `'settings'` (isian di pengaturan) atau `'profile'` (isian di profil). Union literal: hanya dua nilai ini yang sah.
  source: 'settings' | 'profile'
}

/**
 * parseDeclaredYears: mengubah isian pengguna menjadi angka tahun yang masuk akal.
 *
 * Parameter: `value` isian mentah (angka, teks "3", "2,5", dan sebagainya).
 * Nilai kembali: angka tahun (> 0 dan <= 60), atau `null` bila kosong, 0, negatif, bukan angka, boolean, atau di atas 60.
 *
 * Langkah kerja:
 *   1. Teks dipangkas lalu koma pertama diganti titik (desimal gaya Indonesia "2,5" menjadi 2.5), kemudian dijadikan angka; selain teks langsung dijadikan angka.
 *   2. Tolak boolean, null, dan undefined secara eksplisit: `Number(true)` bernilai 1 dan akan lolos tanpa penjaga ini.
 *   3. Terima hanya angka terhingga (`Number.isFinite`) antara 0 (tidak termasuk) dan 60.
 *
 * Kalau diubah: batas `n <= 60` menolak isian ngawur seperti "2024". Menghapus `n > 0` membuat isian 0 (nilai bawaan kolom) dianggap jawaban pengguna.
 */
/** Angka tahun yang masuk akal dari isian pengguna. Kosong, 0, negatif, bukan angka, atau di atas 60 = null. */
export function parseDeclaredYears(value: unknown): number | null {
  // Ubah masukan ke angka: bila string, buang spasi tepi dan ganti koma desimal (gaya Indonesia, "2,5") dengan titik; bila bukan string, langsung `Number(value)`. Hasil `NaN` bila tidak bisa dibaca.
  const n = typeof value === 'string' ? Number(value.trim().replace(',', '.')) : Number(value)
  // Terima hanya bila bukan boolean, bukan null atau undefined, angkanya terhingga (`isFinite`), lebih dari 0, dan paling banyak 60 tahun; selain itu kembalikan null. Pengecekan boolean perlu karena `Number(true)` bernilai 1 dan akan lolos.
  return typeof value !== 'boolean' && value !== null && value !== undefined && Number.isFinite(n) && n > 0 && n <= 60 ? n : null
}

/**
 * resolveDeclaredYears: menentukan satu angka resmi dari dua sumber.
 *
 * Parameter: `settingsYears` (Pengaturan Otomasi, `years_of_experience`) dan `profileYears` (`profiles.experience_years`).
 * Nilai kembali: `{ years, source }` atau `null` bila keduanya kosong atau 0 (0 adalah nilai bawaan kolom, bukan jawaban).
 *
 * Urutan prioritas: Pengaturan Otomasi dulu; bila tidak sah, baru profil. Sama dengan urutan jawaban formulir yang sudah ada, supaya surat dan formulir memakai angka yang sama.
 *
 * Kalau diubah: menukar urutan membuat angka profil mengalahkan angka di Pengaturan Otomasi; jawaban formulir dan surat bisa tidak sama dengan yang pengguna lihat di pengaturan.
 */
/**
 * Angka yang dinyatakan pengguna: nilai positif di Pengaturan Otomasi menang, lalu profiles.experience_years.
 * null bila keduanya kosong atau 0 (0 adalah nilai bawaan kolom, bukan jawaban pengguna).
 */
export function resolveDeclaredYears(settingsYears: unknown, profileYears: unknown): DeclaredYears | null {
  // Coba isian di pengaturan lebih dulu (prioritas pertama).
  const fromSettings = parseDeclaredYears(settingsYears)
  // Kalau sah, pakai itu dan tandai sumbernya `settings`.
  if (fromSettings !== null) return { years: fromSettings, source: 'settings' }
  // Kalau pengaturan kosong atau tidak sah, coba isian di profil.
  const fromProfile = parseDeclaredYears(profileYears)
  // Kalau sah, pakai itu dan tandai sumbernya `profile`.
  if (fromProfile !== null) return { years: fromProfile, source: 'profile' }
  // Dua-duanya tidak sah: tidak ada angka resmi, kembalikan null (jaga angka pengalaman tidak dipaksakan).
  return null
}

/**
 * yearsLabelEn: label Inggris untuk prompt. 1 menjadi "1 year", selain itu "N years" (termasuk 2.5 menjadi "2.5 years"). Operator `? :` di dalam template string memilih akhiran 's'.
 */
/** "3 years" / "1 year" / "2.5 years" untuk prompt berbahasa Inggris. */
export function yearsLabelEn(years: number): string {
  // Template literal: angka + "year" atau "years" (akhiran "s" kecuali tepat 1). Contoh: 3 menjadi "3 years", 1 menjadi "1 year".
  return `${years} year${years === 1 ? '' : 's'}`
}

/**
 * yearsLabelId: label Indonesia untuk catatan ke pengguna, mis. "3 tahun". Tidak ada bentuk jamak di bahasa Indonesia.
 */
/** "3 tahun" untuk catatan ke pengguna. */
export function yearsLabelId(years: number): string {
  // Contoh: 3 menjadi "3 tahun". Bahasa Indonesia tidak memakai bentuk jamak.
  return `${years} tahun`
}

/**
 * experienceFigureRule: kalimat aturan prompt yang mengunci satu angka pengalaman.
 *
 * Isinya (bahasa Inggris, karena prompt model berbahasa Inggris): total pengalaman kandidat persis sekian tahun; kalau menyebut lama bekerja, tulis hanya angka itu; jangan menulis angka tahun atau bulan lain, jangan mengubahnya menjadi bulan, dan jangan mempersempitnya ke satu jenis peran.
 *
 * Kalau diubah: melonggarkan kalimat (mis. menghapus "never convert it into months") membuka kembali masalah "16 months" vs "3 years" yang menjadi alasan file ini dibuat. Pemeriksa teks di bawah tetap menangkap pelanggaran, tetapi aturan prompt mencegahnya sejak awal.
 */
/** Aturan prompt: angka tunggal, dan tidak ada angka lain. Bahasa Inggris karena prompt model berbahasa Inggris. */
export function experienceFigureRule(years: number): string {
  // Teks aturan (bahasa Inggris) untuk prompt: angka pengalaman adalah persis sekian tahun dari profil; bila model menyebut lama kerja, hanya boleh angka itu; dilarang angka lain, dilarang diubah ke bulan, dilarang dipersempit ke satu jenis peran. Bila aturan ini dihapus, model bebas menulis "5 years of experience" padahal profil mencatat 3.
  return `The candidate's total work experience is exactly ${yearsLabelEn(years)}, from the profile. If you say how long the candidate has worked, write only "${yearsLabelEn(years)}". Never write any other number of years or months of experience, never convert it into months, and never narrow it to one kind of role.`
}

/**
 * WORD_NUMBERS: kamus kata bilangan (Indonesia dan Inggris, 1 sampai 12) ke angka. "dua belas" ditulis dengan tanda kutip karena mengandung spasi. Dipakai agar "tiga tahun" atau "three years" ikut dikenali sebagai durasi.
 */
const WORD_NUMBERS: Record<string, number> = {
  // Kata bilangan 1 sampai 11 dalam bahasa Indonesia (satu sampai sebelas).
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10, sebelas: 11,
  // "dua belas" (dua kata, jadi kuncinya diberi tanda kutip) dan padanan Inggris one sampai eleven.
  'dua belas': 12, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  // Padanan Inggris untuk 12.
  twelve: 12,
}
/**
 * NUMBER_ALT: potongan pola regex (sebagai teks) untuk bagian "angka" pada durasi. Isinya tiga alternatif dipisah `|`: angka digit dengan desimal opsional (`\d+(?:[.,]\d+)?`, mis. 3, 2.5, 2,5), frasa "dua belas" (diletakkan sebelum "dua" supaya yang panjang dicoba lebih dulu), lalu semua kata bilangan lain dari WORD_NUMBERS. Backslash ditulis dua kali (`\\d`) karena berada di dalam string biasa.
 */
const NUMBER_ALT = `\\d+(?:[.,]\\d+)?|dua belas|${Object.keys(WORD_NUMBERS).filter((k) => k !== 'dua belas').join('|')}`
/**
 * DURATION_RE: regex pengenal durasi ("3 tahun", "16 months", "1 yr", "setahun").
 *
 * Bagian pola:
 *   - `(?<![\p{L}\p{N}.,])`: lookbehind negatif, angka tidak boleh didahului huruf, digit, titik, atau koma (supaya "v2 years" atau bagian dari "2.5" tidak terpotong salah). `\p{L}` dan `\p{N}` = kategori Unicode huruf dan angka.
 *   - `(NUMBER_ALT)`: grup 1, angkanya.
 *   - `[\s-]*\+?[\s-]*`: spasi atau tanda hubung, tanda plus opsional ("5+ years", "6-month").
 *   - `(tahun|thn|years?|yrs?|bulan|bln|months?|mos?)`: grup 2, satuannya.
 *   - `(?![\p{L}\p{N}])`: lookahead negatif, satuan tidak boleh disambung huruf ("monthly" tidak cocok).
 *   - `|\b(setahun|sebulan)\b`: alternatif kedua, grup 3: kata utuh "setahun" atau "sebulan".
 * Flag `giu`: g = cari semua kemunculan, i = abaikan besar kecil huruf, u = mode Unicode (wajib untuk `\p{...}`).
 */
const DURATION_RE = new RegExp(
  // Pola yang dirakit sebagai string: (1) lookbehind negatif supaya angka bukan bagian kata atau angka lain, (2) grup 1 angka atau kata bilangan (`NUMBER_ALT`), (3) spasi atau tanda hubung opsional dan "+" opsional, (4) grup 2 satuan (tahun, thn, year(s), yr(s), bulan, bln, month(s), mo(s)), (5) lookahead negatif supaya satuan tidak lanjut jadi kata lain; atau alternatif lain: grup 3 "setahun" atau "sebulan". Backslash ditulis dua kali karena berada di dalam string biasa.
  `(?<![\\p{L}\\p{N}.,])(${NUMBER_ALT})[\\s-]*\\+?[\\s-]*(tahun|thn|years?|yrs?|bulan|bln|months?|mos?)(?![\\p{L}\\p{N}])|\\b(setahun|sebulan)\\b`,
  // Flag: `g` semua kecocokan, `i` huruf besar kecil tidak dibedakan, `u` mode unicode (perlu untuk `\p{L}`).
  'giu',
)
/**
 * YEAR_UNIT: regex pembeda satuan. Satuan yang berawalan tahun/thn/year/yr berarti tahun; selain itu dianggap bulan.
 */
const YEAR_UNIT = /^(?:tahun|thn|year|yr)/i

// Durasi hanya dihitung sebagai klaim lama pengalaman bila kalimatnya menyebut pengalaman. "selama 4 tahun kuliah" atau
// "magang 6 bulan" tanpa kata itu adalah hal lain.
// Dua kata kunci konteks. EXPERIENCE_WORD: kalimat di sekitar durasi harus memuat salah satu kata pengalaman (Inggris atau Indonesia). EDUCATION_WORD: bila kalimat memuat kata pendidikan atau pelatihan (kuliah, study, degree, bootcamp, semester, school, dan sebagainya), durasinya bukan klaim pengalaman kerja dan dilewati.
const EXPERIENCE_WORD = /experience|experienced|pengalaman|berpengalaman/i
// Kata pendidikan atau pelatihan (kuliah, studi, sarjana, degree, bootcamp, kursus, course, training, semester, sekolah, dan sebagainya). Kalau kalimat memuat salah satunya, durasinya bukan pengalaman kerja.
const EDUCATION_WORD = /kuliah|studi|study|studying|studied|pendidikan|sarjana|degree|bootcamp|kursus|course|pelatihan|training|semester|sekolah|school/i
/**
 * ROLE_AFTER dan ROLE_BEFORE: dua regex penyaring durasi yang menempel pada satu peran.
 *
 * ROLE_AFTER diuji pada 40 karakter SESUDAH durasi: sesudah spasi atau tanda hubung dan awalan opsional (long, paid, unpaid, full-time, part-time), muncul kata seperti internship, contract, program, project, role, position, magang, kontrak, proyek, cuti. Contoh yang disaring: "6-month internship", "magang 6 bulan".
 * ROLE_BEFORE diuji pada 40 karakter SEBELUM durasi: kata peran itu lalu perangkai opsional (of, for, lasting, selama, sekitar, about, around) tepat sebelum angka, seperti "internship of 6 months". Tanda `$` di ujung pola berarti "tepat di akhir potongan".
 *
 * Kalau diubah: menghapus kedua regex ini membuat surat untuk lowongan magang ikut ditandai dan kalimatnya dihapus (kasus Artra, 3 Desember 2026). Daftar kata yang terlalu luas membuat klaim "5 years of project experience" lolos tanpa diperiksa.
 */
// STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure.test.ts) | E2E BELUM
// Durasi yang menempel pada satu peran ("6-month internship", "magang 6 bulan", "internship of 6 months") adalah lama
// peran itu, bukan total pengalaman. Tanpa ini, surat untuk lowongan magang (kasus Artra) ikut ditandai dan kalimatnya dihapus.
const ROLE_AFTER = /^[\s-]*(?:long\s+|paid\s+|unpaid\s+|full[\s-]time\s+|part[\s-]time\s+)?(?:internships?|interns?\b|contracts?|programs?|programmes?|placements?|projects?|roles?|positions?|assignments?|leave|magang|kontrak|proyek|program|cuti|penempatan)/i
// Penyaring peran sebelum durasi: kata magang, kontrak, proyek, peran, cuti, dan sejenisnya (opsional diikuti of/for/lasting/selama/sekitar dan about/around) tepat di ujung potongan teks sebelum angka. Contoh: "internship of 6 months".
const ROLE_BEFORE = /(?:internships?|interns?|contracts?|programs?|programmes?|placements?|projects?|roles?|positions?|assignments?|leave|magang|kontrak|proyek|cuti|penempatan)\s+(?:of\s+|for\s+|lasting\s+|selama\s+|sekitar\s+)?(?:about\s+|around\s+)?$/i

/**
 * RawDuration: satu durasi mentah hasil pemindaian teks.
 *
 *   - start, end: posisi awal dan akhir (eksklusif) di teks.
 *   - months: nilai dalam bulan.
 *   - isYear, isMonth: apakah satuannya tahun, atau bulan. Durasi gabungan "1 year 4 months" memiliki keduanya false.
 */
interface RawDuration {
  // Posisi awal kecocokan di teks.
  start: number
  // Posisi akhir kecocokan di teks.
  end: number
  // Lama dalam bulan.
  months: number
  // Benar bila satuannya tahun (bahan untuk menggabung "1 year 4 months").
  isYear: boolean
  // Benar bila satuannya bulan.
  isMonth: boolean
}

/**
 * rawDurations: memindai teks dan mengumpulkan semua durasi yang cocok dengan DURATION_RE.
 *
 * Parameter: `text` teks surat atau jawaban.
 * Nilai kembali: larik RawDuration berurutan menurut posisi.
 *
 * Langkah kerja:
 *   1. `text.matchAll(DURATION_RE)` mengembalikan semua kecocokan (butuh flag g).
 *   2. Bila grup 3 terisi ("setahun"/"sebulan"): 12 atau 1 bulan.
 *   3. Selain itu baca angka dari grup 1: kata bilangan lewat WORD_NUMBERS, atau angka biasa (koma diganti titik). Angka tidak sah atau <= 0 dilewati.
 *   4. Satuan tahun: bulan = dibulatkan(angka x 12). Satuan bulan: bulan = angka apa adanya.
 *
 * Efek samping: tidak ada.
 */
function rawDurations(text: string): RawDuration[] {
  // Wadah hasil.
  const out: RawDuration[] = []
  // `matchAll` mengembalikan semua kecocokan `DURATION_RE` di teks; dikerjakan satu per satu.
  for (const m of text.matchAll(DURATION_RE)) {
    // `m.index` bisa `undefined` menurut tipe TypeScript untuk hasil `matchAll`; `?? 0` memberi nilai cadangan 0. `end` dihitung dari panjang teks yang cocok (`m[0]`).
    const start = m.index ?? 0
    // Posisi akhir = awal + panjang teks yang cocok (`m[0]`).
    const end = start + m[0].length
    // Grup 3 hanya terisi bila alternatif kedua yang cocok: kata "setahun" atau "sebulan" (tanpa angka).
    if (m[3]) {
      // Alternatif "setahun/sebulan" (tanpa angka): benar bila "setahun".
      const year = m[3].toLowerCase() === 'setahun'
      // Simpan: setahun = 12 bulan, sebulan = 1 bulan.
      out.push({ start, end, months: year ? 12 : 1, isYear: year, isMonth: !year })
      // Lanjut ke kecocokan berikutnya.
      continue
    }
    // Grup 1: angka atau kata bilangan, huruf kecil.
    const key = m[1].toLowerCase()
    // Operator `in` memeriksa apakah kunci ada di kamus kata bilangan. Bila ya, pakai nilainya; bila tidak, angka ditulis dengan digit dan koma desimal diganti titik sebelum diubah ke angka.
    const n = key in WORD_NUMBERS ? WORD_NUMBERS[key] : Number(key.replace(',', '.'))
    // Abaikan angka tidak sah (NaN atau nol atau negatif) dan lanjut.
    if (!Number.isFinite(n) || n <= 0) continue
    // Cek grup 2 (satuan) apakah awalan tahun/thn/year/yr (`YEAR_UNIT`).
    const isYear = YEAR_UNIT.test(m[2])
    // Simpan durasi: satuan tahun dikali 12 dan dibulatkan (mis. 2,5 tahun = 30 bulan), satuan bulan apa adanya.
    out.push({ start, end, months: isYear ? Math.round(n * 12) : n, isYear, isMonth: !isYear })
  }
  // Kembalikan semua durasi mentah.
  return out
}

/**
 * mergeYearMonth: menggabungkan "tahun lalu bulan" yang berdekatan menjadi satu durasi, mis. "1 year 4 months" atau "1 tahun dan 4 bulan" menjadi 16 bulan.
 *
 * Parameter: `items` hasil rawDurations; `text` teks aslinya (untuk memeriksa teks di antara dua durasi).
 * Syarat gabung: durasi sebelumnya murni tahun, durasi sekarang murni bulan, dan teks di antaranya hanya spasi dengan "and", "dan", "&", atau koma (opsional). Hasil gabungan memakai bulan = jumlah keduanya dan ditandai bukan tahun dan bukan bulan, sehingga tidak digabung lagi.
 *
 * Kalau diubah: tanpa fungsi ini "16 months (1 year 4 months)" menghasilkan dua klaim terpisah yang saling bertentangan.
 */
/** "1 year 4 months", "1 tahun dan 4 bulan": tahun lalu bulan di dekatnya dijadikan satu durasi. */
function mergeYearMonth(items: RawDuration[], text: string): RawDuration[] {
  // Wadah hasil gabungan.
  const out: RawDuration[] = []
  // Telusuri durasi berurutan sesuai posisi di teks.
  for (const cur of items) {
    // `prev` = elemen terakhir yang sudah masuk keluaran (undefined bila belum ada). Kondisi `prev && ...` mencegah akses pada undefined.
    const prev = out[out.length - 1]
    // Gabung bila durasi sebelumnya persis "N tahun" saja (bukan campuran), durasi sekarang "N bulan", dan teks di antaranya hanya "and", "dan", "&", koma, atau kosong.
    if (prev && prev.isYear && !prev.isMonth && cur.isMonth && /^\s*(?:and|dan|&|,)?\s*$/i.test(text.slice(prev.end, cur.start))) {
      // Ganti elemen terakhir dengan satu durasi gabungan: mulai dari awal tahun, selesai di akhir bulan, bulan dijumlah. Contoh: 1 tahun + 4 bulan menjadi 16 bulan.
      out[out.length - 1] = { start: prev.start, end: cur.end, months: prev.months + cur.months, isYear: false, isMonth: false }
    } else { // Kalau tidak memenuhi syarat gabung:
      // Masukkan durasi apa adanya.
      out.push(cur)
    }
  }
  // Kembalikan daftar yang sudah digabung.
  return out
}

/**
 * sentenceWindow: mengambil potongan kalimat di sekitar sebuah klaim, supaya kata "experience" atau "kuliah" dari kalimat lain tidak ikut menentukan.
 *
 * Parameter: `text` teks penuh; `start`, `end` posisi klaim; `reach` jangkauan ke kiri dan kanan (bawaan 50 karakter).
 * Nilai kembali: potongan teks kalimat yang memuat klaim.
 *
 * Langkah kerja:
 *   1. Ambil jendela `reach` karakter di kiri dan kanan klaim.
 *   2. Sisi kiri: cari batas kalimat terakhir (`.`, `!`, `?` yang diikuti spasi, atau baris baru) dan mulai sesudahnya. Titik desimal "2.5" tidak dianggap batas karena tidak diikuti spasi.
 *   3. Sisi kanan: cari batas kalimat pertama dan berhenti di situ.
 */
/** Bagian kalimat di sekitar klaim, supaya kata "experience" atau "kuliah" dari kalimat lain tidak ikut menentukan. */
function sentenceWindow(text: string, start: number, end: number, reach = 50): string {
  // Titik awal jendela: `reach` (50) karakter sebelum klaim, tidak kurang dari 0.
  let from = Math.max(0, start - reach)
  // Titik akhir jendela: `reach` karakter sesudah klaim, tidak lebih dari panjang teks.
  let to = Math.min(text.length, end + reach)
  // Potongan teks sebelum klaim.
  const before = text.slice(from, start)
  // Regex: satu karakter `.`, `!`, atau `?` yang diikuti spasi (lookahead `(?=\s)`, tidak ikut dikonsumsi), ATAU karakter baris baru. `[...matchAll()]` mengubah iterator menjadi larik, dan `.pop()` mengambil kecocokan TERAKHIR (batas kalimat terdekat di sebelah kiri klaim).
  const cut = [...before.matchAll(/[.!?](?=\s)|\n/g)].pop()
  // Kalau ada batas kalimat sebelumnya, geser awal jendela ke sesudah batas itu (`index + 1`) supaya hanya kalimat yang sama.
  if (cut) from += (cut.index ?? 0) + 1
  // Potongan teks sesudah klaim.
  const after = text.slice(end, to)
  // `search` mengembalikan posisi kecocokan pertama, atau -1 bila tidak ada. Pola: tanda akhir kalimat diikuti spasi atau akhir teks (`$`), atau baris baru.
  const stop = after.search(/[.!?](?=\s|$)|\n/)
  // Kalau ada batas kalimat sesudahnya (hasil `search` bukan -1), potong akhir jendela di situ.
  if (stop >= 0) to = end + stop
  // Kembalikan potongan kalimat di sekitar klaim.
  return text.slice(from, to)
}

/**
 * extractExperienceClaims: mencari klaim lama pengalaman di sebuah teks.
 *
 * Parameter: `text` teks surat atau jawaban AI (apa pun; `String(text ?? '')` menjaga null).
 * Nilai kembali: larik ExperienceClaim, masing-masing berisi potongan teks, nilai dalam bulan, dan posisinya. Contoh: "16 months (1 year 4 months) of technical experience" menghasilkan klaim 16 bulan.
 *
 * Langkah kerja:
 *   1. Pindai durasi (`rawDurations`) lalu gabungkan tahun+bulan (`mergeYearMonth`).
 *   2. Lewati durasi 0 atau negatif.
 *   3. Lewati durasi yang menempel pada kata peran (ROLE_AFTER dalam 40 karakter sesudahnya, ROLE_BEFORE dalam 40 karakter sebelumnya).
 *   4. Ambil potongan kalimatnya (`sentenceWindow`); lewati bila tidak memuat kata pengalaman atau memuat kata pendidikan.
 *   5. Sisanya dicatat sebagai klaim.
 *
 * Efek samping: tidak ada.
 *
 * Kalau diubah: melonggarkan langkah 3 atau 4 membuat angka seperti "4 tahun kuliah" atau "magang 6 bulan" ikut ditandai sebagai klaim pengalaman (peringatan palsu). Mengetatkannya membuat klaim yang sebenarnya salah lolos tanpa peringatan.
 */
/** Durasi yang menempel pada kata pengalaman, dalam bulan. "16 months (1 year 4 months) of technical experience" menghasilkan 16 dan 16. */
export function extractExperienceClaims(text: string): ExperienceClaim[] {
  // Ubah masukan ke string (null atau undefined menjadi string kosong).
  const source = String(text ?? '')
  // Wadah klaim hasil.
  const out: ExperienceClaim[] = []
  // Telusuri durasi: mentah, lalu digabung (tahun + bulan), satu per satu.
  for (const d of mergeYearMonth(rawDurations(source), source)) {
    // Durasi nol atau negatif dilewati.
    if (d.months <= 0) continue
    // Dua penyaring peran: 40 karakter setelah durasi diuji ROLE_AFTER, dan 40 karakter sebelum durasi (dibatasi `Math.max(0, ...)` agar tidak negatif di awal teks) diuji ROLE_BEFORE. Salah satu cocok berarti durasi itu lama satu peran, bukan total pengalaman.
    if (ROLE_AFTER.test(source.slice(d.end, d.end + 40)) || ROLE_BEFORE.test(source.slice(Math.max(0, d.start - 40), d.start))) continue
    // Ambil kalimat di sekitar klaim untuk diperiksa kata konteksnya.
    const around = sentenceWindow(source, d.start, d.end)
    // Klaim hanya dihitung bila kalimatnya menyebut pengalaman DAN tidak menyebut pendidikan atau pelatihan.
    if (!EXPERIENCE_WORD.test(around) || EDUCATION_WORD.test(around)) continue
    // Klaim lolos: simpan teksnya (dipangkas), lamanya dalam bulan, dan posisinya.
    out.push({ text: source.slice(d.start, d.end).trim(), months: d.months, index: d.start })
  }
  // Kembalikan semua klaim lama pengalaman.
  return out
}

/**
 * findExperienceMismatches: klaim lama pengalaman di teks yang nilainya berbeda dari angka resmi.
 *
 * Parameter: `text` teks yang diperiksa; `years` angka resmi (tahun).
 * Nilai kembali: larik ExperienceClaim yang bulannya tidak sama dengan `Math.round(years * 12)`. Larik kosong berarti teks konsisten atau tidak menyebut durasi.
 *
 * Kalau diubah: perbandingan dilakukan dalam bulan dan persis sama (`!==`), jadi "3 years" untuk angka resmi 3 lolos dan "36 months" juga lolos (36 bulan = 3 tahun). Membuat toleransi (mis. selisih 1 bulan) akan meloloskan "35 months" yang sebenarnya angka lain.
 */
/** Klaim lama pengalaman yang nilainya berbeda dari angka profil. Kosong bila teks konsisten (atau tidak menyebut durasi). */
export function findExperienceMismatches(text: string, years: number): ExperienceClaim[] {
  // Angka resmi dalam bulan (tahun dikali 12, dibulatkan).
  const expected = Math.round(years * 12)
  // Ambil klaim di teks, lalu `filter` hanya yang jumlah bulannya BERBEDA dari angka resmi. Hasil kosong berarti teks konsisten.
  return extractExperienceClaims(text).filter((c) => c.months !== expected)
}

/**
 * experienceMismatchNote: membuat catatan peringatan (bahasa Indonesia) untuk pengguna tentang angka yang berbeda.
 *
 * Parameter: `claims` klaim yang berbeda; `years` angka profil yang benar; `where` nama bagian teks, mis. 'Surat' atau 'Jawaban "..."'.
 * Nilai kembali: satu kalimat, mis. `Surat menyebut lama pengalaman "16 months", sedangkan profilmu mencatat 3 tahun. Periksa dan samakan angkanya sebelum menyetujui.`
 *
 * Teknik: `new Set(...)` membuang klaim kembar, `[...set]` mengubahnya jadi larik, `slice(0, 4)` membatasi empat contoh, `join(', ')` menyatukannya.
 *
 * Kalau diubah: teks catatan ini dikenali kembali oleh regex di services/approval-answers.service.ts (untuk membersihkan catatan lama) dan dijaga tes tests/experience-figure-regenerate.test.ts; ubah kalimatnya bersama regex itu.
 */
/** Catatan untuk pengguna (Bahasa Indonesia): angka mana yang berbeda dan angka profil yang benar. */
export function experienceMismatchNote(claims: ExperienceClaim[], years: number, where: string): string {
  // Ambil teks tiap klaim yang berbeda: dibungkus tanda kutip, diduplikasi dengan `Set`, dibatasi 4 yang pertama, digabung dengan koma.
  const shown = [...new Set(claims.map((c) => `"${c.text}"`))].slice(0, 4).join(', ')
  // Kalimat catatan untuk pengguna (Indonesia): bagian mana (`where`) menyebut klaim apa, sedangkan profil mencatat berapa tahun, dan ajakan menyamakan angkanya sebelum menyetujui.
  return `${where} menyebut lama pengalaman ${shown}, sedangkan profilmu mencatat ${yearsLabelId(years)}. Periksa dan samakan angkanya sebelum menyetujui.`
}
