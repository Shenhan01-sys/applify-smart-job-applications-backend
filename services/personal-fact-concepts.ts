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
import { classifyPersonalFact, type NeedsUserCategory, type PersonalFactVerdict } from './personal-fact-extras.js'

export type SensitiveConcept =
  | 'national_id'
  | 'date_of_birth'
  | 'hispanic'
  | 'race_ethnicity'
  | 'gender'
  | 'disability'
  | 'veteran'
  | 'sponsorship'
  | 'work_authorization'
  | 'citizenship'
  | 'salary_expected'
  | 'salary_current'
  | 'salary'
  | 'age_requirement'
  | 'age'

const fold = (text: string): string =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

/** Urutan penting: aturan yang lebih spesifik lebih dulu (mis. sponsor visa sebelum izin kerja). */
const CONCEPT_RULES: ReadonlyArray<readonly [SensitiveConcept, RegExp]> = [
  [
    'national_id',
    /\bnik\b|\bktp\b|\bnpwp\b|nomor induk|kartu tanda penduduk|national (?:id|identity)|(?:id|identity|passport|paspor|tax)\s+(?:card\s+)?(?:number|no\b|num\b)|\bssn\b|social security|\btax id\b|nomor identitas|no\.?\s*identitas|nomor paspor|nomor ktp/,
  ],
  ['date_of_birth', /date of birth|birth ?date|\bdob\b|tanggal lahir|tgl\.? lahir|\bborn on\b/],
  ['hispanic', /\bhispanic\b|\blatin[oxae]s?\b/],
  ['race_ethnicity', /\brace\b|\bethnic\w*|\betnis\b|\bsuku\b/],
  ['gender', /\bgender\b|jenis kelamin|\bsex\b/],
  ['disability', /\bdisabilit\w*|\bdisabled\b|\bhandicap\w*|\bdifabel\b|disabilitas|\bcacat\b/],
  ['veteran', /\bveterans?\b|military service|\barmed forces\b|dinas militer/],
  [
    'sponsorship',
    /\bsponsor\w*|memerlukan sponsor|butuh sponsor|\bvisa\b[^?]{0,40}\b(?:require|need|memerlukan|butuh)\b|\b(?:require|need|memerlukan|butuh)\b[^?]{0,40}\bvisa\b/,
  ],
  [
    'work_authorization',
    /\b(?:authori[sz]ed|authori[sz]ation|eligible|eligibility|permitted|allowed|entitled|right)\s+to\s+work|work\s+(?:authori[sz]ation|permit|eligibility|visa|rights?)|\bvisa\b|izin\s+(?:kerja|bekerja)|surat izin kerja|\bkitas\b|\bkitap\b|\bimmigration\b|izin tinggal|legally\s+(?:able|permitted|entitled)/,
  ],
  ['citizenship', /\bcitizen\w*|\bnationalit\w*|warga\s*negara|kewarganegaraan|kebangsaan|\bpassport\b|\bpaspor\b|\bnational of\b/],
]

const SALARY_RE =
  /\b(?:salary|salaries|gaji|compensation|remuneration|ctc|penghasilan|upah|hourly rate|daily rate|day rate|(?:expected|desired|current|last|minimum|target|proposed)\s+pay|pay\s+(?:expectations?|range|rate))\b/
const SALARY_EXPECTED_RE = /\b(?:expect\w*|desired|diharapkan|ekspektasi|harapan|target|proposed|requested|minimum|asking)\b/
const SALARY_CURRENT_RE = /\b(?:current\w*|present|last|previous|saat ini|terakhir|sekarang|existing)\b/
const AGE_REQUIREMENT_RE =
  /\b(?:over|above|older than|at least|minimum age(?: of)?)\s+(?:the age of\s+)?(?:18|21|eighteen|twenty[- ]one)\b|\b(?:18|21)\s*(?:\+|years?\s+(?:old|of age)|yrs?\s+old|tahun|or older|and (?:older|over))|\b(?:usia|umur|berusia)\s*(?:minimal\s*)?(?:18|21)\b|\bage of (?:18|21)\b|\blegal age\b/
const AGE_RE = /\bage\b|\bumur\w*|\busia\w*|\bberusia\b|\byears old\b|\byears? of age\b/

/** Konsep fakta pribadi dari label, atau null bila bukan salah satunya. Hanya label yang dibaca, bukan pilihan jawaban. */
export function sensitiveConcept(label: unknown): SensitiveConcept | null {
  const text = fold(typeof label === 'string' ? label : '')
  if (!text) return null
  for (const [concept, re] of CONCEPT_RULES) if (re.test(text)) return concept
  if (SALARY_RE.test(text)) {
    if (SALARY_EXPECTED_RE.test(text)) return 'salary_expected'
    if (SALARY_CURRENT_RE.test(text)) return 'salary_current'
    return 'salary'
  }
  if (AGE_REQUIREMENT_RE.test(text)) return 'age_requirement'
  if (AGE_RE.test(text)) return 'age'
  return null
}

/** Konsep yang jawabannya bergantung pada negara yang disebut di pertanyaan. */
export const COUNTRY_BOUND_CONCEPTS: ReadonlySet<SensitiveConcept> = new Set(['sponsorship', 'work_authorization', 'citizenship'])

export const isSalaryConcept = (c: SensitiveConcept | null): boolean => c === 'salary_expected' || c === 'salary_current' || c === 'salary'

// ---- negara -----------------------------------------------------------------------------------------------

const COUNTRY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['id', /\bindonesia\w*/],
  ['sg', /\bsingapor\w*/],
  ['my', /\bmalaysia\w*/],
  ['us', /\bunited states\b|\bamerika serikat\b|\bamerica\w*|\busa\b|\bu\.s\.a?\b/],
  ['uk', /\bunited kingdom\b|\bbritain\b|\bbritish\b|\bengland\b|\binggris\b|\buk\b|\bu\.k\./],
  ['eu', /\beuropean union\b|\beu\b|\beea\b|\beuropean economic area\b|\bschengen\b|\buni eropa\b/],
  ['au', /\baustrali\w*/],
  ['nz', /\bnew zealand\b|\bselandia baru\b/],
  ['ca', /\bcanad\w*|\bkanada\b/],
  ['de', /\bgerman\w*|\bjerman\b/],
  ['nl', /\bnetherlands\b|\bdutch\b|\bbelanda\b/],
  ['fr', /\bfrance\b|\bfrench\b|\bperancis\b|\bprancis\b/],
  ['ie', /\bireland\b|\birish\b|\birlandia\b/],
  ['jp', /\bjapan\w*|\bjepang\b/],
  ['cn', /\bchina\b|\bchinese\b|\btiongkok\b|\bcina\b/],
  ['hk', /\bhong kong\b/],
  ['tw', /\btaiwan\w*/],
  ['kr', /\bsouth korea\b|\bkorea\w*/],
  ['in', /\bindia\b|\bindian\b/],
  ['ph', /\bphilippin\w*|\bfilipin\w*/],
  ['th', /\bthailand\b|\bthai\b/],
  ['vn', /\bvietnam\w*/],
  ['ae', /\buae\b|\bunited arab emirates\b|\bdubai\b|\babu dhabi\b/],
  ['sa', /\bsaudi\b/],
  ['br', /\bbrazil\w*|\bbrasil\b/],
  ['mx', /\bmexic\w*/],
  ['ch', /\bswitzerland\b|\bswiss\b|\bswiss\b/],
  ['se', /\bsweden\b|\bswedish\b/],
  ['es', /\bspain\b|\bspanish\b|\bspanyol\b/],
  ['it', /\bitaly\b|\bitalian\b|\bitalia\b/],
  ['tr', /\bturkey\b|\bturkiye\b|\bturkish\b/],
]

// "US" huruf kapital hanya dihitung setelah kata depan ("in the US"): "tell us" bukan negara.
const US_CAPS_RE = /\b(?:in|to|for|from|within|of|the|a|an)\s+(?:the\s+)?(?:US|U\.S\.A?)(?![A-Za-z])/

/** Kode negara yang disebut di label (nama, kata sifat kebangsaan, atau singkatan seperti UK, USA, EU). */
export function countriesIn(label: unknown): Set<string> {
  const raw = typeof label === 'string' ? label : ''
  const text = fold(raw)
  const found = new Set<string>()
  if (!text) return found
  for (const [code, re] of COUNTRY_PATTERNS) if (re.test(text)) found.add(code)
  if (US_CAPS_RE.test(raw)) found.add('us')
  return found
}

// ---- mata uang --------------------------------------------------------------------------------------------

const CURRENCY_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['idr', /\bidr\b|\brp\b|\brupiah\b/i],
  ['sgd', /\bsgd\b|\bs\$|\bsingapore dollars?\b/i],
  ['aud', /\baud\b|\ba\$|\baustralian dollars?\b/i],
  ['cad', /\bc\$|\bcanadian dollars?\b/i],
  ['hkd', /\bhkd\b|\bhk\$|\bhong kong dollars?\b/i],
  ['nzd', /\bnzd\b|\bnz\$|\bnew zealand dollars?\b/i],
  ['myr', /\bmyr\b|\brm\b|\bringgit\b/i],
  ['eur', /\beur\b|€|\beuros?\b/i],
  ['gbp', /\bgbp\b|£|\bpounds? sterling\b/i],
  ['jpy', /\bjpy\b|¥|\byen\b/i],
  ['cny', /\bcny\b|\brmb\b|\byuan\b/i],
  ['inr', /\binr\b|₹|\brupees?\b|\blakhs?\b/i],
  ['krw', /\bkrw\b|₩/i],
  ['php', /₱|\bphilippine pesos?\b/i],
  ['thb', /\bthb\b|฿|\bbaht\b/i],
  ['vnd', /\bvnd\b|₫/i],
  ['aed', /\baed\b|\bdirhams?\b/i],
]
const US_DOLLAR_RE = /\busd\b|\bus\$|\bus dollars?\b|\bu\.s\. dollars?\b/i
const GENERIC_DOLLAR_RE = /\$|\bdollars?\b/i
const OTHER_DOLLARS = new Set(['sgd', 'aud', 'cad', 'hkd', 'nzd'])

/** Mata uang yang disebut di teks (kode ISO, simbol, atau nama). "$" polos dihitung USD. */
export function currenciesIn(text: unknown): Set<string> {
  const t = typeof text === 'string' ? text : ''
  const found = new Set<string>()
  if (!t.trim()) return found
  for (const [code, re] of CURRENCY_PATTERNS) if (re.test(t)) found.add(code)
  if (US_DOLLAR_RE.test(t)) found.add('usd')
  else if (GENERIC_DOLLAR_RE.test(t) && ![...found].some((c) => OTHER_DOLLARS.has(c))) found.add('usd')
  return found
}

export function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false
  for (const x of a) if (!b.has(x)) return false
  return true
}

// ---- "years of experience with X" -------------------------------------------------------------------------

const GENERIC_EXPERIENCE_WORDS = new Set([
  'relevant', 'work', 'working', 'total', 'professional', 'overall', 'prior', 'related', 'industry', 'full', 'time', 'practical',
  'hands', 'on', 'similar', 'role', 'roles', 'position', 'positions', 'field', 'this', 'that', 'any', 'your', 'the', 'a', 'an', 'such',
  'job', 'jobs', 'current', 'career', 'years', 'year', 'yrs', 'yr', 'experience', 'experiences', 'of', 'do', 'you', 'have', 'how',
  'many', 'much', 'in', 'with', 'using', 'for', 'tahun', 'pengalaman', 'kerja', 'relevan', 'profesional', 'di', 'bidang', 'dengan',
  'menggunakan', 'dalam', 'bekerja', 'yang', 'anda', 'kamu', 'berapa', 'lama', 'please', 'specify', 'if', 'applicable', 'is', 'are',
])

export interface ExperienceSubject {
  /** Teknologi atau bidang yang disebut, huruf kecil, tanpa kata umum. Kosong bila pertanyaannya pengalaman umum. */
  subject: string
  /** true bila subjek disebut lewat "with/using" atau "years of X experience" (pengalaman umum tidak boleh dipakai). */
  strong: boolean
}

const subjectTokens = (raw: string): string =>
  raw
    .split(/[\s,;:()/]+/)
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((t) => t && !GENERIC_EXPERIENCE_WORDS.has(t))
    .join(' ')

/** Subjek pada label pengalaman ("years of experience with Python" -> python). Bukan label pengalaman: subjek kosong. */
export function experienceSubject(label: unknown): ExperienceSubject {
  const text = fold(typeof label === 'string' ? label : '').replace(/[^a-z0-9+#.\s/(),;:-]/g, ' ')
  const empty: ExperienceSubject = { subject: '', strong: false }
  if (!/\b(?:experience|pengalaman)\b/.test(text) || !/\b(?:years?|yrs?|tahun)\b/.test(text)) return empty

  const direct = /\byears?\s+of\s+(.+?)\s+experience\b/.exec(text)
  if (direct) {
    const subject = subjectTokens(direct[1])
    if (subject) return { subject, strong: true }
  }
  const prep = /\b(?:experience|pengalaman)\b[^?]*?\b(with|using|in|on|of|dengan|menggunakan|di|dalam)\s+(.+)$/.exec(text)
  if (prep) {
    const subject = subjectTokens(prep[2])
    if (subject) return { subject, strong: ['with', 'using', 'dengan', 'menggunakan'].includes(prep[1]) }
  }
  return empty
}

/** true bila dua label pengalaman menyebut teknologi yang berbeda. Pengalaman umum vs teknologi tertentu juga bentrok bila tegas. */
export function experienceSubjectConflict(a: unknown, b: unknown): boolean {
  const x = experienceSubject(a)
  const y = experienceSubject(b)
  if (x.subject && y.subject) return x.subject !== y.subject
  if (x.subject) return x.strong
  if (y.subject) return y.strong
  return false
}

// ---- klasifikator perencana -------------------------------------------------------------------------------

export type PlannerPersonalCategory = NeedsUserCategory | 'salary' | 'age' | 'date_of_birth'

export interface PlannerPersonalVerdict {
  category: PlannerPersonalCategory
  reason: string
}

/**
 * Klasifikator fakta pribadi untuk perencana ekstensi: kelas dasar (`classifyPersonalFact`, salinan worker) plus gaji, usia,
 * dan tanggal lahir yang belum ada di sana. Menambahkannya di `personal-fact-extras.ts` mematahkan tes kesamaan salinan worker.
 */
export function classifyPlannerPersonalFact(label: unknown, options?: unknown): PlannerPersonalVerdict | null {
  const base: PersonalFactVerdict | null = classifyPersonalFact(label, options)
  if (base) return base
  const concept = sensitiveConcept(label)
  if (isSalaryConcept(concept)) return { category: 'salary', reason: 'Gaji dan ekspektasi gaji hanya kamu yang tahu.' }
  if (concept === 'age') return { category: 'age', reason: 'Usiamu hanya kamu yang tahu.' }
  if (concept === 'date_of_birth') return { category: 'date_of_birth', reason: 'Tanggal lahirmu hanya kamu yang tahu.' }
  return null
}
