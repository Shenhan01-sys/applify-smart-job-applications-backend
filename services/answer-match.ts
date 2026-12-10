/**
 * services/answer-match.ts: pencocokan fleksibel namun aman antara pertanyaan di formulir dan jawaban tersimpan pengguna (`user_form_answers`).
 *
 * PERAN FILE
 * Pengguna pernah menjawab "Berapa umurmu?"; formulir lain menanyakan "Age". Agar jawaban tidak diminta ulang, file ini mencari jawaban tersimpan untuk sebuah label tanpa harus sama persis. Tiga tingkat: (1) kunci sama persis, (2) konsep sama
 * (sinonim ID-EN seperti umur/usia/age) lewat `SYNONYM_BUCKETS`, (3) tumpang-tindih kata inti (skor >= 0,72, minimal 2 kata). Ada PENJAGA agar pertanyaan berlawanan tidak pernah tertukar (mulai vs selesai, gaji saat ini vs diharapkan, SMA vs kuliah,
 * sponsor visa vs izin kerja, negara berbeda, mata uang berbeda, teknologi berbeda pada "years of experience with X"). Jawaban pribadi sensitif diperlakukan lebih ketat lewat `savedAnswerMayFillPersonalField`.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (`findFlexibleSavedAnswer`, `savedAnswerConcept`, `savedAnswerMayFillPersonalField`, tipe `SavedAnswerEntry`) pada POST /api/extension/plan-form di api/routes/extension.ts.
 * - Memanggil services/personal-fact-concepts.ts (`sensitiveConcept`, `countriesIn`, `currenciesIn`, `sameSet`, `isSalaryConcept`, `experienceSubjectConflict`, `COUNTRY_BOUND_CONCEPTS`).
 * - Fungsi murni: tanpa jaringan dan database.
 *
 * ANALOGI LARAVEL
 * Mirip fitur pencarian fuzzy (seperti Scout/`LIKE` dengan sinonim) tetapi dengan aturan veto: kecocokan dibatalkan bila ada konflik makna.
 *
 * DAFTAR ISI
 * - SavedAnswerEntry, STOPWORDS, SYNONYM_BUCKETS, CONFLICT_GROUPS: data pencocokan.
 * - normalizeKey, contentTokens, conceptTag, hasDirectionConflict: pembantu.
 * - isZeroSalaryAnswer, pairConflict: penjaga konflik.
 * - findFlexibleSavedAnswer, savedAnswerMayFillPersonalField, savedAnswerConcept: fungsi yang diekspor.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak cukup mencocokkan kata? "Start date" dan "End date" berkata mirip tetapi berlawanan; menukar jawabannya fatal. Karena itu ada `CONFLICT_GROUPS` dan `pairConflict` sebagai veto.
 * 2. Bagaimana skor tumpang-tindih dihitung? `max(jaccard, containment * 0,9)` dengan jaccard = irisan/gabungan kata inti dan containment = irisan/jumlah kata di label terpendek; harus >= 0,72 dan irisan minimal 2 kata.
 * 3. Kenapa jawaban sensitif (visa, gaji, kewarganegaraan) diperketat? Kesalahan menjawab fakta pribadi merugikan pengguna; jawaban hanya dipakai bila pertanyaan tersimpannya jelas sama (konsep, negara, mata uang cocok).
 */
/**
 * Pencocokan jawaban tersimpan (`user_form_answers`) yang fleksibel namun aman untuk perencana ekstensi:
 *   1. Cocok persis lewat `questionKey(label)`.
 *   2. Cocok kanonis (normalisasi pengisi kalimat & sinonim ID-EN seperti umur/usia/age, tempat lahir/birth place).
 *   3. Cocok tumpang-tindih kata inti (>= 0.72 overlap, min 2 token) dengan penjaga agar makna berlawanan
 *      (mis. start vs end, current vs expected, high school vs university) tidak pernah tertukar.
 *
 * Penjaga tambahan untuk cocok kanonis dan tumpang-tindih (`pairConflict`): konsep fakta pribadi yang berbeda (sponsor visa vs
 * izin kerja), negara yang berbeda (izin kerja di Amerika Serikat vs Inggris), mata uang gaji yang berbeda, dan teknologi
 * yang berbeda pada "years of experience with X" tidak pernah dianggap pertanyaan yang sama.
 */
// Dari personal-fact-concepts.ts: `sensitiveConcept(label)` (konsep fakta pribadi dari label atau null), `countriesIn`, `currenciesIn` (himpunan negara/mata uang yang disebut), `sameSet`, `isSalaryConcept`, `experienceSubjectConflict` (teknologi berbeda pada "years of experience with X"), dan `COUNTRY_BOUND_CONCEPTS`.
import {
  COUNTRY_BOUND_CONCEPTS,
  countriesIn,
  currenciesIn,
  experienceSubjectConflict,
  isSalaryConcept,
  sameSet,
  sensitiveConcept,
} from './personal-fact-concepts.js'

// SavedAnswerEntry: satu jawaban tersimpan: `key` (kunci pertanyaan), `label` (teks pertanyaan asli), `answer`.
export interface SavedAnswerEntry {
  key: string
  label: string
  answer: string
}

// Kata-kata umum yang diabaikan saat menghitung kata inti (Inggris dan Indonesia): what, is, your, the, ..., apa, apakah, berapa, yang, anda, silakan, ... `Set` dipakai untuk pengecekan cepat.
const STOPWORDS = new Set([
  'what', 'is', 'are', 'your', 'the', 'a', 'an', 'in', 'of', 'for', 'to', 'do', 'you', 'have', 'please',
  'enter', 'select', 'provide', 'tell', 'us', 'currently', 'current', 'present', 'now', 'about',
  'apa', 'apakah', 'berapa', 'siapa', 'dimana', 'di', 'mana', 'yang', 'anda', 'kamu', 'mu', 'nya',
  'silakan', 'isi', 'pilih', 'masukkan', 'tuliskan', 'sebutkan', 'saat', 'ini', 'sekarang', 'terkait',
])

// SYNONYM_BUCKETS: daftar "ember" konsep: pasangan `[regex, nama konsep]`. Dua label yang jatuh ke ember yang sama dianggap menanyakan hal sama walau kata berbeda (umur/usia/age = `concept_age`; tempat lahir/birth place; tanggal lahir/dob; tahun lulus; nama SMA;
// lama pengalaman; ekspektasi gaji; gaji saat ini; portofolio; kewarganegaraan; negara paspor; negara domisili; jurusan/major; gender; ras/etnis; hispanic; nama universitas; di atas 18 tahun; bersedia relokasi; notice period; kapan bisa bergabung).
// Urutan penting: pola pertama yang cocok menang (`conceptTag`). Notice period ditaruh SEBELUM "kapan bisa bergabung" supaya label yang menyebut keduanya ikut notice period. `\b` = batas kata; `(?:...)` = grup tanpa penangkapan; `i` = tidak peduli huruf besar/kecil.
// Kalau diubah: menambah ember baru memperluas pencocokan; pola yang terlalu longgar menyebabkan jawaban terpakai pada pertanyaan yang salah.
const SYNONYM_BUCKETS: Array<[RegExp, string]> = [
  [/\b(?:umur(?:mu|nya)?|usia(?:mu|nya)?|age)\b/i, 'concept_age'],
  [/\b(?:tempat lahir|kota lahir|birth\s*place|place of birth|city of birth)\b/i, 'concept_birth_place'],
  [/\b(?:tanggal lahir|tgl lahir|birth\s*date|date of birth|dob)\b/i, 'concept_birth_date'],
  [/\b(?:tahun lulus|graduation year|year of (?:high school )?graduation|high school graduation year)\b/i, 'concept_grad_year'],
  [/\b(?:nama sma|nama sekolah menengah|high school name|senior high school)\b/i, 'concept_high_school'],
  [/\b(?:lama pengalaman|tahun pengalaman|years? of(?: relevant| work)? experience|total(?: work)? experience)\b/i, 'concept_exp_years'],
  [/\b(?:ekspektasi gaji|gaji yang diharapkan|expected (?:monthly )?salary|desired salary)\b/i, 'concept_expected_salary'],
  [/\b(?:gaji saat ini|gaji terakhir|current (?:monthly )?salary|last salary received)\b/i, 'concept_current_salary'],
  [/\b(?:portofolio|portfolio)(?: link| url)?\b/i, 'concept_portfolio'],
  [/\b(?:kewarganegaraan|nationality|citizenship)\b/i, 'concept_nationality'],
  [/\b(?:negara paspor|passport country)\b/i, 'concept_passport_country'],
  [/\b(?:in which country do you(?: currently)? (?:work|live|reside)|country you currently (?:work|live|reside) in|country of residence|negara domisili)\b/i, 'concept_residence_country'],
  [/\b(?:discipline|major(?: of study)?|field of study|jurusan|program studi)\b/i, 'concept_major'],
  [/\b(?:which gender|gender identity|gender|jenis kelamin)\b/i, 'concept_gender'],
  [/\b(?:race(?: or ethnicity)?|ethnicity|suku|etnis)\b/i, 'concept_race_ethnicity'],
  [/\b(?:hispanic|latino|latina)\b/i, 'concept_hispanic'],
  [/^(?:(?:name of |your |last )?(?:university|universitas|college|kampus|institut|institution|almamater)(?: name)?|school(?: name)?|nama sekolah|nama universitas)$/i, 'concept_university'],
  [/\b(?:over the age of 18|18 years old|usia 18|berusia 18)\b/i, 'concept_over_18'],
  [/\b(?:bersedia relokasi|willing to relocate|relocation)\b/i, 'concept_relocate'],
  // OTO-16: "How long is your Notice Period?" dan "When can you start working (notice period)?" pertanyaan yang sama.
  // Ditaruh sebelum concept_join_when supaya label yang menyebut keduanya ikut konsep notice period.
  [/\b(?:notice period|masa pemberitahuan|one month notice|how much notice)\b/i, 'concept_notice_period'],
  [/\b(?:kapan bisa bergabung|how soon are you able to join|earliest start date|ketersediaan mulai)\b/i, 'concept_join_when'],
]

// CONFLICT_GROUPS: pasangan regex yang saling berlawanan makna; bila satu label cocok kiri dan label lain cocok kanan, keduanya TIDAK boleh dianggap sama: (mulai/start/awal/from/dari) vs (selesai/end/akhir/until/to/sampai); (saat ini/current/terakhir/last/previous) vs (diharapkan/expected/desired);
// (SMA/high school) vs (universitas/college/kampus/bachelor/s1/s2/master/school selain high school; `(?<!high\s)school` lookbehind negatif); (first/depan) vs (last/belakang).
const CONFLICT_GROUPS: ReadonlyArray<[RegExp, RegExp]> = [
  [/\b(?:start|mulai|awal|from|dari)\b/i, /\b(?:end|berakhir|akhir|selesai|until|to|sampai)\b/i],
  [/\b(?:current|saat ini|terakhir|last|previous)\b/i, /\b(?:expected|desired|diharapkan|ekspektasi)\b/i],
  [/\b(?:high school|sma|smk|sekolah menengah)\b/i, /\b(?:university|universitas|college|kampus|bachelor|s1|s2|master|(?<!high\s)school)\b/i],
  [/\b(?:first|depan)\b/i, /\b(?:last|belakang)\b/i],
]

// normalizeKey: menormalkan label menjadi kunci pembanding: NFKD + buang tanda aksen (`[̀-ͯ]`), huruf kecil, buang "(required)/(wajib)/(wajib diisi)", buang bintang `*`, selain a-z0-9 menjadi spasi, `trim`, potong 200 karakter, `trim` lagi (sesudah potong bisa ada spasi di ujung).
const normalizeKey = (label: string): string =>
  String(label ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\((?:required|wajib|wajib diisi)\)/g, '')
    .replace(/\*/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 200)
    .trim()

// contentTokens: kata inti sebuah label: kunci dinormalkan, dipecah per spasi, kata satu huruf dan stopword dibuang. Dipakai skor tumpang-tindih.
function contentTokens(label: string): string[] {
  const key = normalizeKey(label)
  if (!key) return []
  return key.split(' ').filter((t) => t.length > 1 && !STOPWORDS.has(t))
}

// conceptTag: mencari ember konsep pertama yang cocok dengan label; null bila tidak ada.
function conceptTag(label: string): string | null {
  const k = normalizeKey(label)
  if (!k) return null
  for (const [re, tag] of SYNONYM_BUCKETS) {
    if (re.test(k)) return tag
  }
  return null
}

// hasDirectionConflict: true bila dua label jatuh di dua sisi berlawanan pada salah satu `CONFLICT_GROUPS` (dicek dua arah).
function hasDirectionConflict(a: string, b: string): boolean {
  for (const [left, right] of CONFLICT_GROUPS) {
    if ((left.test(a) && right.test(b)) || (right.test(a) && left.test(b))) return true
  }
  return false
}

// Catatan: dua blok komentar berurutan di bawah. Blok pertama menjelaskan `pairConflict` (didefinisikan setelah `isZeroSalaryAnswer`); blok kedua menjelaskan `isZeroSalaryAnswer`.
/**
 * true bila dua label tidak boleh dianggap pertanyaan yang sama walau katanya mirip: konsep fakta pribadi berbeda,
 * negara berbeda, mata uang gaji berbeda, atau teknologi berbeda. Pertanyaan berkonsep negara (visa, izin kerja,
 * kewarganegaraan) dan gaji juga bentrok bila hanya salah satu yang menyebut negara atau mata uang.
 */
// isZeroSalaryAnswer: true bila jawaban gaji adalah nol polos ("0", "IDR 0", "Rp 0", "0,00"). Regex: `^\s*(?:(?:[a-z]{3}|rp\.?|[$€£¥])\s*)?0+(?:[.,]0+)*\s*$` = spasi opsional, awalan mata uang opsional (kode tiga huruf, "rp"/"rp.", atau simbol), satu atau lebih angka nol, desimal nol opsional, spasi. Flag `i`.
// Gaji nol bernilai sama di mata uang apa pun sehingga beda mata uang pada label tidak membatalkannya. "none" atau "tidak ada" tidak dihitung.
/**
 * Jawaban gaji nol ("0", "IDR 0", "Rp 0") bernilai sama di mata uang apa pun, jadi beda mata uang pada label tidak membuatnya
 * salah. Hanya angka nol polos dengan kode mata uang opsional; "none" atau "tidak ada" tidak dihitung.
 */
export function isZeroSalaryAnswer(answer: unknown): boolean {
  return /^\s*(?:(?:[a-z]{3}|rp\.?|[$€£¥])\s*)?0+(?:[.,]0+)*\s*$/i.test(String(answer ?? ''))
}

// pairConflict: veto kecocokan dua label.
//
// Parameter: `fieldLabel` (label di formulir), `savedLabel` (label tersimpan), `savedAnswer` (opsional). Nilai kembali: true bila keduanya TIDAK boleh dianggap pertanyaan yang sama.
// Langkah: (1) konsep fakta pribadi berbeda (sponsor visa vs izin kerja): konflik; (2) kedua label menyebut negara tetapi berbeda: konflik; konsep terikat negara tetapi hanya salah satu menyebut negara: konflik; (3) konsep gaji tetapi mata uang berbeda (kecuali jawaban nol): konflik; (4) teknologi berbeda pada "years of experience with X": konflik.
function pairConflict(fieldLabel: string, savedLabel: string, savedAnswer?: string): boolean {
  const fc = sensitiveConcept(fieldLabel)
  const sc = sensitiveConcept(savedLabel)
  if (fc !== sc) return true

  const fieldCountries = countriesIn(fieldLabel)
  const savedCountries = countriesIn(savedLabel)
  if (fieldCountries.size > 0 && savedCountries.size > 0 && !sameSet(fieldCountries, savedCountries)) return true
  if (fc && COUNTRY_BOUND_CONCEPTS.has(fc) && !sameSet(fieldCountries, savedCountries)) return true

  if (isSalaryConcept(fc) && !sameSet(currenciesIn(fieldLabel), currenciesIn(savedLabel)) && !isZeroSalaryAnswer(savedAnswer)) return true

  return experienceSubjectConflict(fieldLabel, savedLabel)
}

// findFlexibleSavedAnswer: mencari jawaban tersimpan untuk label formulir tanpa harus sama persis.
//
// Parameter: `label`, `saved` (daftar jawaban tersimpan). Nilai kembali: entri yang cocok atau `undefined`.
// Langkah kerja:
// 1. Kunci label kosong atau tidak ada jawaban tersimpan = tidak ada.
// 2. Tingkat 1, cocok persis: kunci ternormalisasi sama.
// 3. Tingkat 2, konsep: label masuk ember konsep; ambil entri berember sama yang tidak konflik arah dan tidak ditolak `pairConflict`.
// 4. Tingkat 3, tumpang-tindih: label harus punya minimal 2 kata inti; untuk tiap entri (yang tidak konflik) hitung irisan kata (minimal 2), skor = `max(jaccard, containment * 0,9)`; ambil skor tertinggi yang >= 0,72.
// Efek samping: tidak ada. Kalau diubah: menurunkan 0,72 membuat lebih banyak jawaban terpakai tetapi menaikkan risiko salah jawab; menghapus penjaga konflik membuat pertanyaan berlawanan bisa tertukar.
/**
 * Cari jawaban tersimpan untuk label formulir tanpa harus sama persis huruf-demi-huruf.
 * Tetap aman: tidak pernah menukar pertanyaan berlawanan (mulai vs selesai, gaji saat ini vs ekspektasi, SMA vs kuliah).
 */
export function findFlexibleSavedAnswer(label: string, saved: readonly SavedAnswerEntry[]): SavedAnswerEntry | undefined {
  const exactKey = normalizeKey(label)
  if (!exactKey || saved.length === 0) return undefined
  const direct = saved.find((e) => normalizeKey(e.key) === exactKey)
  if (direct) return direct

  const targetTag = conceptTag(label)
  if (targetTag) {
    for (const entry of saved) {
      const srcText = entry.label || entry.key
      if (conceptTag(srcText) === targetTag && !hasDirectionConflict(label, srcText) && !pairConflict(label, srcText, entry.answer)) {
        return entry
      }
    }
  }

  const targetTokens = contentTokens(label)
  if (targetTokens.length < 2) return undefined
  // `Set` kata inti label target, untuk pengecekan keanggotaan cepat (`candSet.has(t)`).
  const targetSet = new Set(targetTokens)

  let best: SavedAnswerEntry | undefined
  let bestScore = 0
  for (const entry of saved) {
    const srcText = entry.label || entry.key
    if (hasDirectionConflict(label, srcText) || pairConflict(label, srcText, entry.answer)) continue
    const candTokens = contentTokens(srcText)
    if (candTokens.length < 2) continue
    const candSet = new Set(candTokens)
    let hit = 0
    for (const t of targetSet) if (candSet.has(t)) hit++
    if (hit < 2) continue
    // `new Set([...targetSet, ...candSet]).size` = jumlah kata unik gabungan kedua label (penyebut Jaccard).
    const union = new Set([...targetSet, ...candSet]).size
    const jaccard = hit / union
    const containment = hit / Math.min(targetSet.size, candSet.size)
    const score = Math.max(jaccard, containment * 0.9)
    if (score >= 0.72 && score > bestScore) {
      bestScore = score
      best = entry
    }
  }
  return best
}

// savedAnswerMayFillPersonalField: boleh tidaknya jawaban tersimpan mengisi kolom fakta pribadi (kewarganegaraan, visa, izin kerja, nomor identitas, gender, ras, Hispanic, disabilitas, veteran, gaji, usia, tanggal lahir, dan sejenisnya). Dipakai perencana ekstensi untuk token `{{saved_answer_N}}` yang dipilih model.
//
// Parameter: `field` ({ label, options? }), `saved`. Nilai kembali: boolean. Jawaban boleh dipakai hanya bila pertanyaan tersimpannya jelas sama: kunci/label sama persis; ATAU konsep sama dan (untuk visa, izin kerja, kewarganegaraan) negara sama, dan (untuk gaji) mata uang sama
// (juga terhadap pilihan jawaban dan isi jawaban, kecuali gaji nol); ATAU untuk kelas pribadi di luar daftar konsep, pencocok deterministik `findFlexibleSavedAnswer` memilih entri yang sama. Selain itu ditahan: kolomnya menjadi pertanyaan untuk pengguna.
// Fungsi murni. Kalau diubah: melonggarkan syarat negara/mata uang bisa menaruh jawaban visa AS di kolom visa Inggris.
/**
 * Boleh tidaknya jawaban tersimpan mengisi kolom fakta pribadi (kewarganegaraan, visa, izin kerja, nomor identitas, gender,
 * ras, Hispanic, disabilitas, veteran, gaji, usia, tanggal lahir, dan kelas pribadi lain). Dipakai perencana ekstensi untuk
 * token `{{saved_answer_N}}` yang dipilih model. Jawaban boleh dipakai hanya bila pertanyaan tersimpannya jelas sama:
 *   - kunci pertanyaannya sama persis; atau
 *   - konsepnya sama DAN, untuk visa, izin kerja, dan kewarganegaraan, negara yang disebut sama; dan, untuk gaji, mata uang
 *     yang disebut sama (juga terhadap pilihan jawaban dan isi jawaban); atau
 *   - untuk kelas pribadi di luar daftar konsep, pencocok deterministik `findFlexibleSavedAnswer` memilih entri yang sama.
 * Selain itu ditahan: kolomnya menjadi pertanyaan untuk pengguna.
 */
export function savedAnswerMayFillPersonalField(
  field: { label: string; options?: readonly string[] | null },
  saved: SavedAnswerEntry
): boolean {
  const fieldKey = normalizeKey(field.label)
  if (!fieldKey) return false
  const savedLabel = saved.label || saved.key
  if (fieldKey === normalizeKey(saved.key) || fieldKey === normalizeKey(savedLabel)) return true

  const fc = sensitiveConcept(field.label)
  if (!fc) return findFlexibleSavedAnswer(field.label, [saved]) === saved
  if (sensitiveConcept(savedLabel) !== fc) return false
  if (hasDirectionConflict(field.label, savedLabel)) return false

  if (COUNTRY_BOUND_CONCEPTS.has(fc) && !sameSet(countriesIn(field.label), countriesIn(savedLabel))) return false

  if (isSalaryConcept(fc)) {
    const fieldLabelCurrencies = currenciesIn(field.label)
    const savedLabelCurrencies = currenciesIn(savedLabel)
    // Gaji nol (mis. belum pernah bekerja) sama di mata uang apa pun (OTO-16).
    if (isZeroSalaryAnswer(saved.answer)) return true
    if (!sameSet(fieldLabelCurrencies, savedLabelCurrencies)) return false
    const fieldCurrencies = new Set([...fieldLabelCurrencies, ...currenciesIn((field.options ?? []).join(' '))])
    const savedCurrencies = new Set([...savedLabelCurrencies, ...currenciesIn(saved.answer)])
    if (fieldCurrencies.size > 0 && savedCurrencies.size > 0 && !sameSet(fieldCurrencies, savedCurrencies)) return false
  }
  return true
}

// savedAnswerConcept: konsep fakta pribadi dari pertanyaan jawaban tersimpan (null bila bukan fakta pribadi); dipakai penjaga token di perencana.
/** Konsep fakta pribadi dari pertanyaan jawaban tersimpan (null bila bukan fakta pribadi). Dipakai penjaga token di perencana. */
export function savedAnswerConcept(saved: SavedAnswerEntry) {
  return sensitiveConcept(saved.label || saved.key)
}
