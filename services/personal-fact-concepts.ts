/*
 * =====================================================================================================
 * services/personal-fact-concepts.ts  |  KONSEP FAKTA PRIBADI (negara, mata uang, subjek pengalaman)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Applify tidak boleh "meminjam" jawaban dari pertanyaan lain untuk fakta pribadi yang sensitif (kewarganegaraan, visa,
 *   gender, gaji, usia, ...). File ini mengenali konsep itu dari teks label pertanyaan formulir, mendeteksi negara dan
 *   mata uang yang disebut label, serta subjek "years of experience with X". Hasilnya dipakai untuk memastikan jawaban
 *   tersimpan hanya dipakai bila konsep, negara, dan mata uangnya sama. Semua fungsi murni (tanpa jaringan/DB).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-planner.ts (rute POST /api/extension/plan-form di api/routes/extension.ts),
 *   services/answer-match.ts, services/settings-fact-precedence.ts, dan services/salary-currency.ts. File ini memanggil
 *   classifyPersonalFact() di services/personal-fact-extras.ts. Tes: tests/saved-answer-personal-guard.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip kelas "Classifier"/"Rule set": serangkaian regex yang memberi label pada teks, seperti validator bertahap.
 *
 * DAFTAR ISI
 *   SensitiveConcept, fold(), CONCEPT_RULES, SALARY_RE ..., sensitiveConcept()   klasifikasi konsep sensitif
 *   COUNTRY_BOUND_CONCEPTS, isSalaryConcept()   konsep yang terikat negara; apakah konsep gaji
 *   COUNTRY_PATTERNS, countriesIn()             deteksi negara dalam label
 *   CURRENCY_PATTERNS, currenciesIn(), sameSet()   deteksi mata uang dan pembanding himpunan
 *   experienceSubject(), experienceSubjectConflict()   subjek pada "years of experience with X"
 *   classifyPlannerPersonalFact()               klasifikator untuk perencana ekstensi
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa urutan CONCEPT_RULES penting?
 *   J: Loop berhenti pada kecocokan pertama. "sponsorship" (butuh sponsor visa) harus diperiksa sebelum
 *      "work_authorization" yang juga memuat kata "visa"; kalau urutannya dibalik, label sponsor terbaca izin kerja.
 *   T: Mengapa "US" huruf besar hanya dihitung setelah kata depan ("in the US")?
 *   J: Supaya kata "us" dalam kalimat biasa ("tell us...") tidak dianggap negara Amerika Serikat.
 *   T: Mengapa file ini terpisah dari personal-fact-extras.ts?
 *   J: Menurut komentar lama, personal-fact-extras.ts disalin byte demi byte ke worker dan dijaga tes kesamaan; menambah
 *      kelas di sana mematahkan tes itu, jadi tambahan khusus backend ditaruh di sini.
 */
/**
 * Konsep fakta pribadi untuk pencocokan jawaban tersimpan (`answer-match.ts`) dan penjaga perencana ekstensi.
 *
 * Berkas ini khusus backend dan sengaja terpisah dari `personal-fact-extras.ts`: berkas itu disalin byte demi byte ke
 * worker, jadi menambah kelas di sana mematahkan tes kesamaannya. Yang ada di sini:
 *   - `sensitiveConcept`: konsep fakta pribadi yang jawabannya tidak boleh dipinjam dari pertanyaan lain
 *     (kewarganegaraan, visa, izin kerja, nomor identitas, gender, ras, Hispanic, disabilitas, veteran, gaji, usia,
 *     tanggal lahir).
 *   - `countriesIn` dan `currenciesIn`: negara dan mata uang yang disebut pada label. Izin kerja di Amerika Serikat bukan
 *     izin kerja di Inggris, dan gaji dalam USD bukan gaji dalam IDR.
 *   - `experienceSubject`: teknologi pada "years of experience with X".
 *   - `classifyPlannerPersonalFact`: klasifikator fakta pribadi untuk perencana (kelas dasar plus gaji, usia, tanggal lahir).
 * Fungsi murni tanpa akses jaringan atau database.
 */
// classifyPersonalFact(label, options) = klasifikator dasar fakta pribadi (salinan yang sama dengan worker). NeedsUserCategory dan
// PersonalFactVerdict = tipe kategori dan hasil klasifikasi. `type` di dalam kurung kurawal = impor khusus tipe (hilang saat kompilasi).
import { classifyPersonalFact, type NeedsUserCategory, type PersonalFactVerdict } from './personal-fact-extras.js'

// Union tipe literal: daftar konsep fakta pribadi sensitif yang dikenali. 'age_requirement' = pertanyaan syarat usia (mis. "di atas 18
// tahun"), berbeda dari 'age' = menanyakan usia pengguna.
export type SensitiveConcept =
  | 'national_id'  // NIK atau KTP
  | 'date_of_birth'  // tanggal lahir
  | 'hispanic'  // hispanic
  | 'race_ethnicity'  // ras atau etnis
  | 'gender'  // jenis kelamin
  | 'disability'  // disabilitas
  | 'veteran'  // veteran
  | 'sponsorship'  // sponsor visa
  | 'work_authorization'  // izin kerja
  | 'citizenship'  // kewarganegaraan
  | 'salary_expected'  // gaji yang diharapkan
  | 'salary_current'  // gaji saat ini
  | 'salary'  // gaji (tak jelas)
  | 'age_requirement'  // syarat usia
  | 'age'  // usia

// Menyeragamkan teks sebelum dicocokkan regex: String(text ?? '') (null jadi ''), `normalize('NFKD')` (memecah huruf beraksen menjadi
// huruf dasar + tanda aksen), `replace` regex rentang U+0300-U+036F (membuang tanda-tanda aksen gabungan itu), huruf kecil, spasi berulang jadi satu, trim.
const fold = (text: string): string =>
  // Ubah ke teks.
  String(text ?? '')
    // Pisahkan huruf dan tanda aksen.
    .normalize('NFKD')
    // Buang tanda aksen.
    .replace(/[̀-ͯ]/g, '')
    // Huruf kecil.
    .toLowerCase()
    // Rapatkan spasi.
    .replace(/\s+/g, ' ')
    // Buang spasi pinggir.
    .trim()

/** Urutan penting: aturan yang lebih spesifik lebih dulu (mis. sponsor visa sebelum izin kerja). */
// Daftar aturan [konsep, regex]; sensitiveConcept memeriksanya berurutan dan berhenti pada kecocokan pertama.
//   national_id        NIK/KTP/NPWP, "nomor induk", kartu tanda penduduk, national id, nomor paspor/ID/pajak, SSN, social security, tax id
//   date_of_birth      date of birth, birthdate, DOB, tanggal lahir, tgl lahir, "born on"
//   hispanic           hispanic, latino/latina/latinx
//   race_ethnicity     race, ethnic*, etnis, suku
//   gender             gender, jenis kelamin, sex
//   disability         disability*, disabled, handicap*, difabel, disabilitas, cacat
//   veteran            veteran(s), military service, armed forces, dinas militer
//   sponsorship        sponsor*, "memerlukan sponsor", "butuh sponsor", atau kata visa berdekatan (<= 40 karakter, tanpa "?") dengan require/need/butuh
//   work_authorization authorized/eligible/permitted/... to work, work authorization/permit/visa/rights, visa, izin kerja, kitas, kitap, immigration, izin tinggal
//   citizenship        citizen*, nationalit*, warga negara, kewarganegaraan, kebangsaan, passport/paspor, "national of"
// Notasi regex: `\b` = batas kata; `\w*` = nol atau lebih huruf/angka; `[^?]{0,40}` = paling banyak 40 karakter bukan "?";
// `(?:a|b)` = kelompok tanpa menangkap; `?` setelah huruf = opsional. Teks sudah di-fold (huruf kecil, tanpa aksen).
// Kalau diubah: urutan yang terbalik membuat label lebih umum menelan label yang lebih spesifik.
const CONCEPT_RULES: ReadonlyArray<readonly [SensitiveConcept, RegExp]> = [
  [
    'national_id',  // konsep
    /\bnik\b|\bktp\b|\bnpwp\b|nomor induk|kartu tanda penduduk|national (?:id|identity)|(?:id|identity|passport|paspor|tax)\s+(?:card\s+)?(?:number|no\b|num\b)|\bssn\b|social security|\btax id\b|nomor identitas|no\.?\s*identitas|nomor paspor|nomor ktp/,  // pola NIK, KTP, NPWP, dan nomor identitas
  ],
  ['date_of_birth', /date of birth|birth ?date|\bdob\b|tanggal lahir|tgl\.? lahir|\bborn on\b/],  // tanggal lahir
  ['hispanic', /\bhispanic\b|\blatin[oxae]s?\b/],  // hispanic atau latino
  ['race_ethnicity', /\brace\b|\bethnic\w*|\betnis\b|\bsuku\b/],  // ras atau etnis
  ['gender', /\bgender\b|jenis kelamin|\bsex\b/],  // jenis kelamin
  ['disability', /\bdisabilit\w*|\bdisabled\b|\bhandicap\w*|\bdifabel\b|disabilitas|\bcacat\b/],  // disabilitas
  ['veteran', /\bveterans?\b|military service|\barmed forces\b|dinas militer/],  // veteran
  [
    'sponsorship',  // konsep
    /\bsponsor\w*|memerlukan sponsor|butuh sponsor|\bvisa\b[^?]{0,40}\b(?:require|need|memerlukan|butuh)\b|\b(?:require|need|memerlukan|butuh)\b[^?]{0,40}\bvisa\b/,  // pola sponsor visa
  ],
  [
    'work_authorization',  // konsep
    /\b(?:authori[sz]ed|authori[sz]ation|eligible|eligibility|permitted|allowed|entitled|right)\s+to\s+work|work\s+(?:authori[sz]ation|permit|eligibility|visa|rights?)|\bvisa\b|izin\s+(?:kerja|bekerja)|surat izin kerja|\bkitas\b|\bkitap\b|\bimmigration\b|izin tinggal|legally\s+(?:able|permitted|entitled)/,  // pola izin kerja
  ],
  ['citizenship', /\bcitizen\w*|\bnationalit\w*|warga\s*negara|kewarganegaraan|kebangsaan|\bpassport\b|\bpaspor\b|\bnational of\b/],  // kewarganegaraan
]

// Regex gaji dan turunannya (teks sudah huruf kecil):
//   SALARY_RE            kata kunci gaji: salary, gaji, compensation, remuneration, ctc, penghasilan, upah, hourly/daily/day rate,
//                        "(expected|desired|current|last|minimum|target|proposed) pay", "pay expectations/range/rate"
//   SALARY_EXPECTED_RE   penanda "ekspektasi": expect*, desired, diharapkan, ekspektasi, harapan, target, proposed, requested, minimum, asking
//   SALARY_CURRENT_RE    penanda "saat ini": current*, present, last, previous, "saat ini", terakhir, sekarang, existing
//   AGE_REQUIREMENT_RE   syarat usia: "over/above/older than/at least/minimum age (of) 18|21|eighteen|twenty-one", "18|21 (+|years old|
//                        tahun|or older|...)", "usia/umur/berusia (minimal) 18|21", "age of 18|21", "legal age"
//   AGE_RE               menanyakan usia: age, umur*, usia*, berusia, "years old", "years of age"
const SALARY_RE =
  /\b(?:salary|salaries|gaji|compensation|remuneration|ctc|penghasilan|upah|hourly rate|daily rate|day rate|(?:expected|desired|current|last|minimum|target|proposed)\s+pay|pay\s+(?:expectations?|range|rate))\b/  // pola kata gaji
const SALARY_EXPECTED_RE = /\b(?:expect\w*|desired|diharapkan|ekspektasi|harapan|target|proposed|requested|minimum|asking)\b/  // pola "diharapkan"
const SALARY_CURRENT_RE = /\b(?:current\w*|present|last|previous|saat ini|terakhir|sekarang|existing)\b/  // pola "saat ini"
const AGE_REQUIREMENT_RE =
  /\b(?:over|above|older than|at least|minimum age(?: of)?)\s+(?:the age of\s+)?(?:18|21|eighteen|twenty[- ]one)\b|\b(?:18|21)\s*(?:\+|years?\s+(?:old|of age)|yrs?\s+old|tahun|or older|and (?:older|over))|\b(?:usia|umur|berusia)\s*(?:minimal\s*)?(?:18|21)\b|\bage of (?:18|21)\b|\blegal age\b/  // pola syarat usia (misalnya "di atas 18 tahun")
const AGE_RE = /\bage\b|\bumur\w*|\busia\w*|\bberusia\b|\byears old\b|\byears? of age\b/  // pola usia

/** Konsep fakta pribadi dari label, atau null bila bukan salah satunya. Hanya label yang dibaca, bukan pilihan jawaban. */
export function sensitiveConcept(label: unknown): SensitiveConcept | null {
  // Langkah: (1) fold label; kosong -> null. (2) Periksa CONCEPT_RULES berurutan: kecocokan pertama menentukan konsep.
  // (3) Bila cocok SALARY_RE: ada penanda "ekspektasi" -> salary_expected; kalau tidak ada penanda itu tapi ada "saat ini" -> salary_current;
  // tidak ada penanda -> 'salary' (ambigu). (4) AGE_REQUIREMENT_RE -> 'age_requirement' (dicek sebelum AGE_RE agar "di atas 18 tahun"
  // tidak dianggap menanyakan usia). (5) AGE_RE -> 'age'. (6) Selain itu null.
  // Kalau diubah: bila AGE_RE dicek lebih dulu, pertanyaan syarat usia ("Are you over 18?") ikut dikira "tanya usia" dan dikosongkan.
  const text = fold(typeof label === 'string' ? label : '')
  // Label kosong: tidak ada konsep.
  if (!text) return null
  // Aturan pertama yang cocok menang.
  for (const [concept, re] of CONCEPT_RULES) if (re.test(text)) return concept
  // Label tentang gaji:
  if (SALARY_RE.test(text)) {
    // "diharapkan" menang atas "saat ini".
    if (SALARY_EXPECTED_RE.test(text)) return 'salary_expected'
    // Gaji saat ini.
    if (SALARY_CURRENT_RE.test(text)) return 'salary_current'
    // Gaji tanpa penanda.
    return 'salary'
  }
  // Syarat usia ("sudah berusia di atas 18 tahun?") bukan pertanyaan usia.
  if (AGE_REQUIREMENT_RE.test(text)) return 'age_requirement'
  // Pertanyaan usia.
  if (AGE_RE.test(text)) return 'age'
  // Tidak ada konsep.
  return null
}

/** Konsep yang jawabannya bergantung pada negara yang disebut di pertanyaan. */
// Konsep yang jawabannya tergantung negara yang disebut di pertanyaan (izin kerja di AS bukan izin kerja di Inggris): sponsorship,
// work_authorization, citizenship. Dipakai pemanggil untuk memastikan negara label sama sebelum meminjam jawaban tersimpan.
export const COUNTRY_BOUND_CONCEPTS: ReadonlySet<SensitiveConcept> = new Set(['sponsorship', 'work_authorization', 'citizenship'])

// Type guard sederhana: true untuk tiga konsep gaji (salary_expected, salary_current, salary). Parameter boleh null.
export const isSalaryConcept = (c: SensitiveConcept | null): boolean => c === 'salary_expected' || c === 'salary_current' || c === 'salary'

// ---- negara -----------------------------------------------------------------------------------------------

// Tabel [kode negara, regex nama/kata sifat kebangsaan/singkatan]. Contoh: 'us' = "united states", "amerika serikat", "america*", "usa", "u.s.a";
// 'uk' = "united kingdom", britain, british, england, inggris, uk; 'eu' = european union, eea, schengen, "uni eropa".
// Flag tidak dipasang karena teks sudah di-fold (huruf kecil, tanpa aksen). Catatan: pola 'ch' memuat `\bswiss\b` dua kali (tidak
// berbahaya, hanya duplikat).
const COUNTRY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['id', /\bindonesia\w*/],  // Indonesia
  ['sg', /\bsingapor\w*/],  // Singapura
  ['my', /\bmalaysia\w*/],  // Malaysia
  ['us', /\bunited states\b|\bamerika serikat\b|\bamerica\w*|\busa\b|\bu\.s\.a?\b/],  // Amerika Serikat
  ['uk', /\bunited kingdom\b|\bbritain\b|\bbritish\b|\bengland\b|\binggris\b|\buk\b|\bu\.k\./],  // Inggris
  ['eu', /\beuropean union\b|\beu\b|\beea\b|\beuropean economic area\b|\bschengen\b|\buni eropa\b/],  // Uni Eropa
  ['au', /\baustrali\w*/],  // Australia
  ['nz', /\bnew zealand\b|\bselandia baru\b/],  // Selandia Baru
  ['ca', /\bcanad\w*|\bkanada\b/],  // Kanada
  ['de', /\bgerman\w*|\bjerman\b/],  // Jerman
  ['nl', /\bnetherlands\b|\bdutch\b|\bbelanda\b/],  // Belanda
  ['fr', /\bfrance\b|\bfrench\b|\bperancis\b|\bprancis\b/],  // Prancis
  ['ie', /\bireland\b|\birish\b|\birlandia\b/],  // Irlandia
  ['jp', /\bjapan\w*|\bjepang\b/],  // Jepang
  ['cn', /\bchina\b|\bchinese\b|\btiongkok\b|\bcina\b/],  // Tiongkok
  ['hk', /\bhong kong\b/],  // Hong Kong
  ['tw', /\btaiwan\w*/],  // Taiwan
  ['kr', /\bsouth korea\b|\bkorea\w*/],  // Korea Selatan
  ['in', /\bindia\b|\bindian\b/],  // India
  ['ph', /\bphilippin\w*|\bfilipin\w*/],  // Filipina
  ['th', /\bthailand\b|\bthai\b/],  // Thailand
  ['vn', /\bvietnam\w*/],  // Vietnam
  ['ae', /\buae\b|\bunited arab emirates\b|\bdubai\b|\babu dhabi\b/],  // Uni Emirat Arab
  ['sa', /\bsaudi\b/],  // Arab Saudi
  ['br', /\bbrazil\w*|\bbrasil\b/],  // Brasil
  ['mx', /\bmexic\w*/],  // Meksiko
  ['ch', /\bswitzerland\b|\bswiss\b|\bswiss\b/],  // Swiss
  ['se', /\bsweden\b|\bswedish\b/],  // Swedia
  ['es', /\bspain\b|\bspanish\b|\bspanyol\b/],  // Spanyol
  ['it', /\bitaly\b|\bitalian\b|\bitalia\b/],  // Italia
  ['tr', /\bturkey\b|\bturkiye\b|\bturkish\b/],  // Turki
]

// "US" huruf kapital hanya dihitung setelah kata depan ("in the US"): "tell us" bukan negara.
// Regex "US" huruf besar: kata depan (in/to/for/from/within/of/the/a/an), opsional "the ", lalu "US" atau "U.S."/"U.S.A" yang tidak diikuti huruf
// (`(?![A-Za-z])` = lookahead negatif). Diuji pada teks ASLI (`raw`), bukan teks huruf kecil, karena yang dicari justru huruf besar "US".
const US_CAPS_RE = /\b(?:in|to|for|from|within|of|the|a|an)\s+(?:the\s+)?(?:US|U\.S\.A?)(?![A-Za-z])/

/** Kode negara yang disebut di label (nama, kata sifat kebangsaan, atau singkatan seperti UK, USA, EU). */
export function countriesIn(label: unknown): Set<string> {
  // Langkah: ambil teks asli (`raw`) dan versi fold; kosong -> himpunan kosong. Tiap pola negara yang cocok menambah kodenya ke Set; US_CAPS_RE
  // (diuji pada `raw`) menambah 'us'. Hasil: Set kode negara (bisa kosong, bisa lebih dari satu).
  const raw = typeof label === 'string' ? label : ''
  // Label dilipat (huruf kecil tanpa aksen).
  const text = fold(raw)
  // Kumpulan kode negara yang ditemukan.
  const found = new Set<string>()
  // Label kosong: tidak ada.
  if (!text) return found
  // Tambahkan negara yang polanya cocok.
  for (const [code, re] of COUNTRY_PATTERNS) if (re.test(text)) found.add(code)
  // "US" huruf besar dicek pada teks asli (setelah kata depan) karena teks sudah dikecilkan di atas.
  if (US_CAPS_RE.test(raw)) found.add('us')
  // Kembalikan kumpulan negara.
  return found
}

// ---- mata uang --------------------------------------------------------------------------------------------

// Tabel [kode mata uang, regex kode/simbol/nama]. Contoh: 'idr' = idr, rp, rupiah; 'sgd' = sgd, "s$", "singapore dollar"; 'eur' = eur, simbol euro, "euros";
// 'inr' = inr, simbol rupee, rupee(s), lakh(s). Flag `i` = tidak peka huruf besar-kecil (teks di sini TIDAK di-fold).
const CURRENCY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['idr', /\bidr\b|\brp\b|\brupiah\b/i],  // rupiah
  ['sgd', /\bsgd\b|\bs\$|\bsingapore dollars?\b/i],  // dolar Singapura
  ['aud', /\baud\b|\ba\$|\baustralian dollars?\b/i],  // dolar Australia
  ['cad', /\bc\$|\bcanadian dollars?\b/i],  // dolar Kanada
  ['hkd', /\bhkd\b|\bhk\$|\bhong kong dollars?\b/i],  // dolar Hong Kong
  ['nzd', /\bnzd\b|\bnz\$|\bnew zealand dollars?\b/i],  // dolar Selandia Baru
  ['myr', /\bmyr\b|\brm\b|\bringgit\b/i],  // ringgit Malaysia
  ['eur', /\beur\b|€|\beuros?\b/i],  // euro
  ['gbp', /\bgbp\b|£|\bpounds? sterling\b/i],  // pound sterling
  ['jpy', /\bjpy\b|¥|\byen\b/i],  // yen Jepang
  ['cny', /\bcny\b|\brmb\b|\byuan\b/i],  // yuan
  ['inr', /\binr\b|₹|\brupees?\b|\blakhs?\b/i],  // rupee India
  ['krw', /\bkrw\b|₩/i],  // won Korea
  ['php', /₱|\bphilippine pesos?\b/i],  // peso Filipina
  ['thb', /\bthb\b|฿|\bbaht\b/i],  // baht
  ['vnd', /\bvnd\b|₫/i],  // dong Vietnam
  ['aed', /\baed\b|\bdirhams?\b/i],  // dirham UAE
]
// US_DOLLAR_RE: dolar AS yang eksplisit (usd, "us$", "us dollar(s)", "u.s. dollar(s)"). GENERIC_DOLLAR_RE: "$" polos atau kata "dollar(s)".
// OTHER_DOLLARS: kode dolar lain; bila salah satunya sudah terdeteksi, "$" polos TIDAK dihitung USD (agar "S$" tidak jadi USD juga).
const US_DOLLAR_RE = /\busd\b|\bus\$|\bus dollars?\b|\bu\.s\. dollars?\b/i
const GENERIC_DOLLAR_RE = /\$|\bdollars?\b/i  // tanda dolar umum atau kata dolar
const OTHER_DOLLARS = new Set(['sgd', 'aud', 'cad', 'hkd', 'nzd'])  // dolar selain AS

/** Mata uang yang disebut di teks (kode ISO, simbol, atau nama). "$" polos dihitung USD. */
export function currenciesIn(text: unknown): Set<string> {
  // Langkah: ambil teks (selain string -> ''); kosong -> himpunan kosong. Tiap pola yang cocok menambah kode. Lalu: bila ada penanda USD eksplisit
  // -> tambah 'usd'; kalau tidak, bila ada "$" polos dan BELUM ada kode dolar lain (`![...found].some(...)`) -> tambah 'usd' ("$" polos dihitung USD).
  // Kalau diubah: bila cek OTHER_DOLLARS dibuang, "S$ 5000" dilaporkan sebagai SGD dan USD sekaligus, sehingga kolom dianggap menyebut dua mata uang.
  const t = typeof text === 'string' ? text : ''
  // Kumpulan kode mata uang yang ditemukan.
  const found = new Set<string>()
  // Teks kosong: tidak ada.
  if (!t.trim()) return found
  // Tambahkan mata uang yang polanya cocok.
  for (const [code, re] of CURRENCY_PATTERNS) if (re.test(t)) found.add(code)
  // Dolar AS eksplisit: usd.
  if (US_DOLLAR_RE.test(t)) found.add('usd')
  // Tanda dolar umum tanpa dolar negara lain: usd.
  else if (GENERIC_DOLLAR_RE.test(t) && ![...found].some((c) => OTHER_DOLLARS.has(c))) found.add('usd')
  // Kembalikan kumpulan mata uang.
  return found
}

// Apakah dua himpunan berisi elemen yang sama persis: ukuran harus sama, lalu semua elemen `a` ada di `b`. `<T>` = generik: bekerja untuk himpunan tipe apa pun.
export function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  // Ukuran berbeda: tidak sama.
  if (a.size !== b.size) return false
  // Ada elemen a yang tidak ada di b: tidak sama.
  for (const x of a) if (!b.has(x)) return false
  // Sama.
  return true
}

// ---- "years of experience with X" -------------------------------------------------------------------------

// Kata-kata umum yang dibuang saat mengambil "subjek" pengalaman (kata bantu, "years", "experience", "relevant", dan padanan Indonesia).
// Yang tersisa setelah dibuang adalah nama teknologi/bidang (mis. "python").
const GENERIC_EXPERIENCE_WORDS = new Set([
  'relevant', 'work', 'working', 'total', 'professional', 'overall', 'prior', 'related', 'industry', 'full', 'time', 'practical',  // kata umum pertanyaan pengalaman (relevant, work, total, professional)
  'hands', 'on', 'similar', 'role', 'roles', 'position', 'positions', 'field', 'this', 'that', 'any', 'your', 'the', 'a', 'an', 'such',  // kata penghubung dan kata umum
  'job', 'jobs', 'current', 'career', 'years', 'year', 'yrs', 'yr', 'experience', 'experiences', 'of', 'do', 'you', 'have', 'how',  // kata umum (years, experience, how, many)
  'many', 'much', 'in', 'with', 'using', 'for', 'tahun', 'pengalaman', 'kerja', 'relevan', 'profesional', 'di', 'bidang', 'dengan',  // kata Indonesia (tahun, pengalaman, kerja, relevan)
  'menggunakan', 'dalam', 'bekerja', 'yang', 'anda', 'kamu', 'berapa', 'lama', 'please', 'specify', 'if', 'applicable', 'is', 'are',  // kata Indonesia lain (menggunakan, dalam, anda, berapa)
])

export interface ExperienceSubject {
  /** Teknologi atau bidang yang disebut, huruf kecil, tanpa kata umum. Kosong bila pertanyaannya pengalaman umum. */  // subjek pengalaman
  subject: string
  /** true bila subjek disebut lewat "with/using" atau "years of X experience" (pengalaman umum tidak boleh dipakai). */
  strong: boolean
}

// Memecah teks di spasi, koma, titik koma, titik dua, tanda kurung, dan garis miring (`/[\s,;:()/]+/`), membuang titik/tanda hubung di tepi
// tiap token, membuang token kosong dan kata umum, lalu menyambung kembali dengan spasi.
const subjectTokens = (raw: string): string =>
  // Mulai dari teks.
  raw
    .split(/[\s,;:()/]+/)  // pecah di spasi dan tanda baca
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))  // buang titik dan tanda hubung di pinggir
    .filter((t) => t && !GENERIC_EXPERIENCE_WORDS.has(t))  // buang kata umum
    .join(' ')  // gabung dengan spasi

/** Subjek pada label pengalaman ("years of experience with Python" -> python). Bukan label pengalaman: subjek kosong. */
export function experienceSubject(label: unknown): ExperienceSubject {
  // Langkah kerja:
  //   1. fold(label), lalu karakter di luar `[a-z0-9+#.\s/(),;:-]` diganti spasi (menjaga "c++", "c#", "node.js").
  //   2. Bukan label pengalaman (tanpa "experience/pengalaman" ATAU tanpa "year(s)/yrs/tahun") -> { subject: '', strong: false }.
  //   3. Bentuk "years of X experience" (`/\byears?\s+of\s+(.+?)\s+experience\b/`, `.+?` = ambil sependek mungkin) -> subjek = X, strong: true.
  //   4. Bentuk "experience ... with/using/in/on/of/dengan/menggunakan/di/dalam X" -> subjek = X; strong hanya bila kata depannya
  //      with/using/dengan/menggunakan.
  //   5. Subjek kosong setelah kata umum dibuang -> kosong (pengalaman umum).
  // `strong` = true berarti pengalaman umum tidak boleh dipakai sebagai jawaban.
  const text = fold(typeof label === 'string' ? label : '').replace(/[^a-z0-9+#.\s/(),;:-]/g, ' ')
  // Hasil kosong.
  const empty: ExperienceSubject = { subject: '', strong: false }
  // Bukan pertanyaan pengalaman dalam tahun: kosong.
  if (!/\b(?:experience|pengalaman)\b/.test(text) || !/\b(?:years?|yrs?|tahun)\b/.test(text)) return empty

  // Pola "years of X experience".
  const direct = /\byears?\s+of\s+(.+?)\s+experience\b/.exec(text)
  // Cocok:
  if (direct) {
    // subjek dari bagian X.
    const subject = subjectTokens(direct[1])
    // Ada subjek: kuat.
    if (subject) return { subject, strong: true }
  }
  // Pola "experience with/using/in X".
  const prep = /\b(?:experience|pengalaman)\b[^?]*?\b(with|using|in|on|of|dengan|menggunakan|di|dalam)\s+(.+)$/.exec(text)
  // Cocok:
  if (prep) {
    // subjek setelah kata depan.
    const subject = subjectTokens(prep[2])
    // Subjek; kuat bila kata depan with, using, dengan, atau menggunakan.
    if (subject) return { subject, strong: ['with', 'using', 'dengan', 'menggunakan'].includes(prep[1]) }
  }
  // Tidak ada pola: kosong.
  return empty
}

/** true bila dua label pengalaman menyebut teknologi yang berbeda. Pengalaman umum vs teknologi tertentu juga bentrok bila tegas. */
export function experienceSubjectConflict(a: unknown, b: unknown): boolean {
  // Konflik bila: kedua label punya subjek dan subjeknya berbeda; atau hanya satu label punya subjek dan subjek itu `strong`
  // (pengalaman umum vs teknologi tertentu yang tegas); selain itu tidak konflik. Dipakai agar jawaban "5 tahun Python" tidak dipinjam untuk "years of Java".
  const x = experienceSubject(a)
  // Subjek pertanyaan kedua.
  const y = experienceSubject(b)
  // Dua subjek ada: konflik bila berbeda.
  if (x.subject && y.subject) return x.subject !== y.subject
  // Hanya subjek pertama ada: konflik bila kuat.
  if (x.subject) return x.strong
  // Hanya subjek kedua ada: konflik bila kuat.
  if (y.subject) return y.strong
  // Tidak ada konflik.
  return false
}

// ---- klasifikator perencana -------------------------------------------------------------------------------

// Kategori hasil klasifikator perencana: kategori dasar dari personal-fact-extras ditambah tiga kategori khusus backend (gaji, usia, tanggal lahir).
// Bentuk verdict: category (kategori) dan reason (alasan yang ditampilkan ke pengguna dalam bahasa Indonesia).
export type PlannerPersonalCategory = NeedsUserCategory | 'salary' | 'age' | 'date_of_birth'

export interface PlannerPersonalVerdict {
  category: PlannerPersonalCategory  // kategori
  reason: string  // alasan untuk pengguna
}

/**
 * Klasifikator fakta pribadi untuk perencana ekstensi: kelas dasar (`classifyPersonalFact`, salinan worker) plus gaji, usia,
 * dan tanggal lahir yang belum ada di sana. Menambahkannya di `personal-fact-extras.ts` mematahkan tes kesamaan salinan worker.
 */
export function classifyPlannerPersonalFact(label: unknown, options?: unknown): PlannerPersonalVerdict | null {
  // Langkah: (1) klasifikator dasar dulu (hasil non-null langsung dikembalikan); (2) konsep gaji -> category 'salary'; (3) 'age' -> 'age';
  // (4) 'date_of_birth' -> 'date_of_birth'; (5) selain itu null. 'age_requirement' sengaja TIDAK dikembalikan: pertanyaan syarat usia
  // ("Are you over 18?") masih boleh dijawab otomatis.
  const base: PersonalFactVerdict | null = classifyPersonalFact(label, options)
  // Aturan dasar sudah menandai: pakai itu.
  if (base) return base
  // Konsep sensitif dari label.
  const concept = sensitiveConcept(label)
  // Gaji: hanya pengguna yang tahu.
  if (isSalaryConcept(concept)) return { category: 'salary', reason: 'Gaji dan ekspektasi gaji hanya kamu yang tahu.' }
  // Usia.
  if (concept === 'age') return { category: 'age', reason: 'Usiamu hanya kamu yang tahu.' }
  // Tanggal lahir.
  if (concept === 'date_of_birth') return { category: 'date_of_birth', reason: 'Tanggal lahirmu hanya kamu yang tahu.' }
  // Bukan fakta pribadi: null.
  return null
}
