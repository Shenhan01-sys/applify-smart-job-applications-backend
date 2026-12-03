import { matchOptionStrict } from './option-match.js'

/**
 * Fakta pendidikan untuk pertanyaan formulir yang membedakan "sudah lulus" dari "sedang berjalan": jenjang gelar,
 * pertanyaan "gelar pertama selesai sebelum/sesudah/pada/paling lambat tahun X", dan "pendidikan tertinggi yang
 * diselesaikan". Semuanya deterministik. Yang tidak bisa dijawab jujur dari data (tahun lulus kosong untuk gelar yang
 * masih berjalan, pertanyaan ambigu) dikembalikan sebagai `{ ask: true }`, bukan ditebak.
 */

export type DegreeLevel = 'high_school' | 'associate' | 'bachelor' | 'applied_bachelor' | 'master' | 'doctor'

const HIGH_SCHOOL_DEGREE_RE = /\b(?:high school|senior high|secondary school|sma|smk|sekolah menengah|ged|a-levels?)\b/i
const HIGH_SCHOOL_INSTITUTION_RE = /^(?:sman?|smkn?|smak)\b|\bhigh school\b/i

/**
 * Baris pendidikan setingkat SMA (kolom `degree` teks bebas, mis. "SMA/IPA", "High School Diploma", "SMK"), atau
 * institusi yang namanya diawali SMA/SMK/SMAN/SMKN. "MA" sengaja tidak dihitung: bisa berarti Master of Arts.
 */
export const isHighSchoolEducation = (r: any): boolean =>
  HIGH_SCHOOL_DEGREE_RE.test(String(r?.degree ?? '')) || HIGH_SCHOOL_INSTITUTION_RE.test(String(r?.institution ?? '').trim())

/** Tahun empat digit yang masuk akal dari kolom integer `start_year`/`end_year`, atau 0 bila tidak ada. */
export const educationYear = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{4}$/.test(v.trim()) ? Number(v) : NaN
  return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : 0
}

/**
 * Jenjang dari teks gelar ("B.Sc.", "S1 Sistem Informasi", "D4 Teknik Informatika", "Master of Arts"). D4 (Diploma 4 atau
 * Sarjana Terapan) setara sarjana (terapan), bukan associate. Teks yang tidak dikenali menghasilkan null, tidak ditebak.
 */
export function degreeLevel(raw: unknown): DegreeLevel | null {
  const t = String(raw ?? '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/[-_/,()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return null
  if (/\b(?:high school|senior high|secondary school|sma|smk|sekolah menengah|ged)\b/.test(t)) return 'high_school'
  if (/\b(?:phd|doctor\w*|doktor|s3|dphil|edd|dba)\b/.test(t)) return 'doctor'
  if (/\b(?:msc|ms|ma|meng|mba|mtech|mkom|mt|mm|s2|magister|master\w*|postgraduate)\b/.test(t)) return 'master'
  if (/\b(?:d4|d iv|diploma 4|diploma iv|sarjana terapan|str|strkom|strt|strse|strak|applied bachelor\w*|bachelor of applied)\b/.test(t)) return 'applied_bachelor'
  if (/\b(?:d1|d2|d3|d iii|diploma 3|diploma iii|diploma|ahli madya|associate\w*|aas|vocational)\b/.test(t)) return 'associate'
  if (/\b(?:bsc|bs|ba|beng|btech|bcom|bba|bfa|llb|skom|ssi|st|se|sh|spd|sarjana|s1|strata 1|bachelor\w*|undergrad\w*)\b/.test(t)) return 'bachelor'
  return null
}

export const isBachelorLevel = (level: DegreeLevel | null): boolean => level === 'bachelor' || level === 'applied_bachelor'

/** Pilihan dropdown (Greenhouse, Workable) per jenjang, dari yang paling spesifik. D4 tidak pernah menjadi Associate. */
const OPTION_CANDIDATES: Record<DegreeLevel, readonly string[]> = {
  bachelor: ["Bachelor's Degree", 'Bachelors', "Bachelor's", 'Bachelor', 'S1', 'Sarjana'],
  applied_bachelor: [
    "Bachelor's Degree (Applied)",
    "Applied Bachelor's Degree",
    'Applied Bachelor',
    'D4',
    'Sarjana Terapan',
    "Bachelor's Degree",
    'Bachelors',
    "Bachelor's",
    'Bachelor',
  ],
  associate: ["Associate's Degree", 'Associates', 'Associate', 'Technical Diploma', 'Diploma', 'D3'],
  master: ["Master's Degree", 'Masters', "Master's", 'Master', 'S2', 'Magister'],
  doctor: ['Doctor of Philosophy (Ph.D.)', 'Doctorate', 'PhD', 'S3', 'Doctor'],
  high_school: ['High School', 'SMA', 'SMK', 'SMA/SMK'],
}

/**
 * Pilihan dropdown untuk satu gelar: cocok persis dengan teks gelar, atau pilihan setara jenjangnya. Tidak ada kecocokan
 * (atau jenjang tak dikenal) menghasilkan null supaya kolom ditanyakan, tidak diisi pilihan lain.
 */
export function degreeOptionFor(degree: string, options: readonly string[]): string | null {
  if (!degree.trim() || options.length === 0) return null
  const direct = matchOptionStrict(degree, [...options])
  if (direct) return direct
  const level = degreeLevel(degree)
  if (!level) return null
  for (const cand of OPTION_CANDIDATES[level]) {
    const hit = matchOptionStrict(cand, [...options])
    if (hit) return hit
  }
  return null
}

const LEVEL_RANK: Record<DegreeLevel, number> = { high_school: 2, associate: 3, bachelor: 4, applied_bachelor: 4, master: 5, doctor: 6 }

/** Baris pendidikan tertinggi yang SUDAH selesai (`is_current` bukan true). Gelar yang sedang berjalan tidak pernah dihitung. */
export function highestCompletedEducation(rows: readonly any[] | null | undefined): any | null {
  const done = (Array.isArray(rows) ? rows : []).filter((r) => r && String(r.institution ?? '').trim() && r.is_current !== true)
  done.sort((a, b) => {
    const rank = (LEVEL_RANK[degreeLevel(b.degree) ?? 'high_school'] ?? 0) - (LEVEL_RANK[degreeLevel(a.degree) ?? 'high_school'] ?? 0)
    return rank || educationYear(b.end_year) - educationYear(a.end_year)
  })
  return done[0] ?? null
}

// ---- pertanyaan "gelar pertama selesai ..." ---------------------------------------------------------------------------

const DEGREE_COMPLETION_RE =
  /\b(?:first(?: university)? degree|bachelor\w*|undergrad\w*)\b[^?]{0,80}\b(?:complet\w*|graduat\w*)\b|\b(?:complet\w*|graduat\w*|finish\w*)\b[^?]{0,60}\b(?:first(?: university)? degree|bachelor\w*|undergrad\w*)\b/i
/** Bentuk Indonesia ("sudah lulus S1?"). Diuji pada label huruf kecil, bukan bentuk ternormalisasi yang membuang angka. */
const ID_DEGREE_COMPLETION_RE =
  /\b(?:sudah|telah)\s+(?:lulus|menyelesaikan|tamat)\b[^?]{0,40}\b(?:s1|sarjana|kuliah|d4|perguruan tinggi)\b|\b(?:lulus|tamat)\s+(?:s1|sarjana|d4)\b/i
/** Kolom teks hanya dijawab Yes/No bila labelnya memang pertanyaan ya/tidak. */
const YES_NO_QUESTION_RE = /^(?:have|has|did|do|does|are|is|were|was|apakah|sudah|pernah)\b/
const EXPECTED_RE =
  /\b(?:expected|anticipated|projected|predicted|planned|scheduled|expect(?:ing)? to (?:complet\w*|graduat\w*|finish\w*)|will (?:be )?(?:complet\w*|graduat\w*|finish\w*)|to be (?:complet\w*|graduat\w*)|akan (?:lulus|selesai)|diperkirakan|estimasi)\b/i
/** Pertanyaan yang jelas menanyakan pendidikan tertinggi atau terakhir. */
const HIGHEST_EDUCATION_RE = /\b(?:highest|latest|last)\b[^?]{0,40}\b(?:education|degree|qualification|schooling)\b|pendidikan terakhir|jenjang terakhir|tingkat pendidikan terakhir/i
/** Bentuk longgar ("degree obtained"): hanya dihitung bila bukan pertanyaan "gelar pertama/sarjana selesai ...". */
const COMPLETED_EDUCATION_RE =
  /\b(?:education|degree|qualification)(?: level)? (?:completed|obtained|attained|earned|achieved)\b|\b(?:completed|obtained|attained|earned|achieved) (?:education|degree|qualification)\b/i

type Direction = 'before' | 'after' | 'in' | 'by'
const DIR_PATTERNS: ReadonlyArray<readonly [Direction, RegExp]> = [
  ['by', /\b(?:on or before|no later than|not later than|by|until|hingga|paling lambat)\s+(?:(?:the )?end of |year |tahun )?$/],
  ['before', /\b(?:before|prior to|earlier than|sebelum)\s+(?:(?:the )?end of |year |tahun )?$/],
  ['after', /\b(?:after|later than|following|sesudah|setelah)\s+(?:(?:the )?end of |year |tahun )?$/],
  ['in', /\b(?:in|during|within|pada|di|tahun)\s+(?:(?:the )?year |tahun )?$/],
]
const CONNECTOR_RE = /(?:,|\/|\bor|\band|\batau|\bdan)\s*$/

export interface YearConstraint {
  direction: Direction
  years: number[]
}

/** Satu batasan tahun dari label, atau `'ambiguous'` (rentang "between A and B", arah campur), atau null (tanpa tahun). */
export function parseYearConstraint(label: string): YearConstraint | 'ambiguous' | null {
  const text = label.toLowerCase()
  const found: Array<{ year: number; dir: Direction | null }> = []
  for (const m of text.matchAll(/\b(?:19|20)\d{2}\b/g)) {
    const pre = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)
    let dir: Direction | null = null
    for (const [d, re] of DIR_PATTERNS) {
      if (re.test(pre)) {
        dir = d
        break
      }
    }
    if (!dir && found.length > 0 && CONNECTOR_RE.test(pre)) dir = found[found.length - 1].dir
    found.push({ year: Number(m[0]), dir })
  }
  if (found.length === 0) return null
  if (/\bbetween\b|\bantara\b|\bfrom\b[^?]{0,20}\bto\b/.test(text)) return 'ambiguous'
  const dirs = new Set(found.map((f) => f.dir))
  const years = [...new Set(found.map((f) => f.year))]
  if (dirs.size === 1) return { direction: (found[0].dir ?? 'in') as Direction, years }
  return 'ambiguous'
}

const meets = (actualYear: number, c: YearConstraint): boolean | null => {
  if (c.direction === 'in') return c.years.includes(actualYear)
  if (c.years.length !== 1) return null
  const y = c.years[0]
  if (c.direction === 'before') return actualYear < y
  if (c.direction === 'after') return actualYear > y
  return actualYear <= y
}

export type DegreeOutcome = { answer: string } | { ask: true } | null

/** Baris gelar yang dimaksud pertanyaan: "first degree" = mulai paling awal; "bachelor"/"undergrad" = baris jenjang sarjana. */
function targetDegreeRow(rows: readonly any[], label: string): any | null {
  const uni = rows.filter((r) => r && String(r.institution ?? '').trim() && !isHighSchoolEducation(r))
  if (uni.length === 0) return null
  const byStart = [...uni].sort((a, b) => (educationYear(a.start_year) || 9999) - (educationYear(b.start_year) || 9999))
  if (/\bfirst\b/.test(label)) return byStart[0]
  const bachelors = byStart.filter((r) => isBachelorLevel(degreeLevel(r.degree)))
  if (bachelors.length > 0) return bachelors[0]
  // Satu-satunya baris kuliah tanpa jenjang yang terbaca bisa saja bukan sarjana: tidak ditebak.
  return null
}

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
  kind: string
  label: string
  options: readonly string[]
  rows: readonly any[] | null | undefined
}): DegreeOutcome {
  const rows = Array.isArray(args.rows) ? args.rows : []
  const label = args.label.toLowerCase()
  const normalized = label.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()

  if ((args.kind === 'select' || args.kind === 'radio' || args.kind === 'text') && (HIGHEST_EDUCATION_RE.test(normalized) || (COMPLETED_EDUCATION_RE.test(normalized) && !DEGREE_COMPLETION_RE.test(normalized)))) {
    const row = highestCompletedEducation(rows)
    if (!row) return { ask: true }
    const degree = String(row.degree ?? '').trim()
    if (args.kind === 'text') return degree ? { answer: degree } : { ask: true }
    const option = degreeOptionFor(degree, args.options)
    return option ? { answer: option } : { ask: true }
  }

  // STATUS UAT-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-degree.test.ts) | E2E BELUM
  // Kolom teks (Dealls) ikut ditangani: dulu hanya select/radio, sehingga "Have you completed your Bachelor Degree?" berupa
  // isian teks jatuh ke model dan terkirim "Yes" padahal gelar masih berjalan.
  const isText = args.kind === 'text' || args.kind === 'textarea'
  if (args.kind !== 'select' && args.kind !== 'radio' && !isText) return null
  if (!DEGREE_COMPLETION_RE.test(normalized) && !ID_DEGREE_COMPLETION_RE.test(label)) return null
  // Kolom teks yang bukan pertanyaan ya/tidak ("kapan lulus?", "hasil gelar atau perkiraan bila belum lulus"): bukan urusan
  // fungsi ini; jalur lain (IPK, fakta, model berbekal tabel education) yang menjawab.
  if (isText && !YES_NO_QUESTION_RE.test(normalized)) return null

  const yesNo = isText || args.options.length === 0 || (matchOptionStrict('Yes', [...args.options]) !== null && matchOptionStrict('No', [...args.options]) !== null)
  if (!yesNo) return null
  const say = (v: 'Yes' | 'No') => ({ answer: v })

  const row = targetDegreeRow(rows, normalized)
  if (!row) return { ask: true }
  const ongoing = row.is_current === true
  const endYear = educationYear(row.end_year)
  const constraint = parseYearConstraint(label)

  if (constraint === 'ambiguous') return { ask: true }
  if (constraint === null) {
    // Tanpa tahun: "sudah selesai?" dijawab dari status baris.
    if (ongoing) return say('No')
    return endYear ? say('Yes') : { ask: true }
  }
  if (!endYear) return { ask: true }

  const expected = EXPECTED_RE.test(label)
  if (!ongoing || expected) {
    const ok = meets(endYear, constraint)
    return ok === null ? { ask: true } : say(ok ? 'Yes' : 'No')
  }
  // Gelar berjalan ditanya sebagai "sudah selesai".
  const y = constraint.years[0]
  if (constraint.direction === 'in') return say('No')
  if (constraint.direction === 'before') return y <= endYear ? say('No') : { ask: true }
  if (constraint.direction === 'by') return y < endYear ? say('No') : { ask: true }
  return { ask: true }
}

// ---- IPK / GPA ------------------------------------------------------------------------------------------------------

export interface GpaFacts {
  /** Nilai IPK apa adanya dari profil ("3.79"). */
  value: string
  /** Skala nilai tersimpan (4 bila `max_gpa` kosong). */
  scale: number
  /** Gelar yang IPK-nya diambil masih berjalan: nilainya sementara, bukan akhir. */
  ongoing: boolean
}

/** Skala untuk teks: "4.00" untuk skala kecil, bilangan bulat apa adanya untuk skala besar ("100"). */
export const formatGpaScale = (scale: number): string => (scale <= 10 ? scale.toFixed(2) : String(scale))

/** Bentuk teks polos "3.79/4.00". */
export const formatGpaText = (g: Pick<GpaFacts, 'value' | 'scale'>): string => `${g.value}/${formatGpaScale(g.scale)}`

/** Label yang menanyakan IPK/GPA atau hasil gelar universitas (bukan IPK SMA). */
const GPA_QUESTION_RE = /\b(?:university )?degree result\b|\bgpa score\b|\b(?:gpa|ipk)\b/
/** Label yang menuntut nilai AKHIR. Tidak berlaku bila label juga menerima nilai sementara atau perkiraan. */
const FINAL_GPA_RE = /\b(?:final|graduat\w*|ipk akhir|ipk lulus|nilai akhir|upon graduation|at graduation)\b/
const INTERIM_OK_RE =
  /\b(?:current|currently|sementara|saat ini|so far|to date|expected|predicted|anticipated|estimat\w*|interim|ongoing|not yet graduated|yet to graduate|belum lulus)\b/

/** Skala yang disebut kolom ("/4", "out of 100", "skala 5", "4.0 scale", "0-4"). */
function statedScales(context: string): number[] {
  const text = context.toLowerCase()
  const out: number[] = []
  const num = (raw: string): number => Number(raw.replace(',', '.'))
  for (const m of text.matchAll(/(?:\/|\bout of\b|\bdari\b|\bskala\b|\bscale(?: of)?\b|\bmax(?:imum)?(?: of)?\b|\b0(?:[.,]0+)?\s*(?:-|–|to|sampai|s\.?d\.?)\s*)\s*(\d+(?:[.,]\d+)?)/g)) out.push(num(m[1]))
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:-?point\s+)?(?:scale|skala)\b/g)) out.push(num(m[1]))
  return out.filter((n) => Number.isFinite(n) && n > 0)
}

/** Bagian IPK pada halaman yang memecahnya jadi dua kolom ("[3.90] / [4.00]"): kolom nilai dan kolom skala. */
export type GpaPart = 'value' | 'scale'

/** Akhiran id/name kolom skala setelah camelCase dipecah: `..._answer_max`, `gpaScale`, `gpa-out-of`. */
const GPA_SCALE_ATTR_RE = /(?:^|[_\-.\[\]\s])(?:max|maximum|scale|skala|out_?of)$/
/** Placeholder skala IPK yang umum: "4", "4.0", "4.00", "5", "10", "100". */
const GPA_SCALE_PLACEHOLDER_RE = /^(?:4|5|10|100)(?:[.,]0+)?$/
/** Placeholder contoh nilai IPK ("3.90"). */
const GPA_SAMPLE_PLACEHOLDER_RE = /^\d{1,3}(?:[.,]\d+)?$/

const hasScaleAttr = (c: { elementId?: string; name?: string }): boolean =>
  [c.elementId, c.name].some((raw) => {
    const attr = String(raw ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().trim()
    return attr !== '' && GPA_SCALE_ATTR_RE.test(attr)
  })

const isGpaQuestionText = (question: string): boolean => {
  const normalized = question.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()
  return GPA_QUESTION_RE.test(normalized) && !/\bhigh school\b|\bsma\b|\bsmk\b/.test(normalized)
}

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
  controls: ReadonlyArray<{ controlId: string; kind: string; question: string; elementId?: string; name?: string; placeholder?: string }>
): Map<string, GpaPart> {
  const groups = new Map<string, typeof controls[number][]>()
  for (const c of controls) {
    if (c.kind !== 'text' || !isGpaQuestionText(c.question)) continue
    const key = c.question.toLowerCase().replace(/\s+/g, ' ').trim()
    groups.set(key, [...(groups.get(key) ?? []), c])
  }
  const parts = new Map<string, GpaPart>()
  for (const group of groups.values()) {
    if (group.length !== 2) continue
    const byAttr = group.filter(hasScaleAttr)
    const placeholder = (c: (typeof group)[number]) => String(c.placeholder ?? '').trim()
    const byPlaceholder = group.filter((c) => GPA_SCALE_PLACEHOLDER_RE.test(placeholder(c)))
    let scale: (typeof group)[number] | undefined
    if (byAttr.length === 1) scale = byAttr[0]
    else if (byAttr.length === 0 && byPlaceholder.length === 1) {
      const sibling = group.find((c) => c !== byPlaceholder[0])!
      if (GPA_SAMPLE_PLACEHOLDER_RE.test(placeholder(sibling))) scale = byPlaceholder[0]
    }
    if (!scale) continue
    for (const c of group) parts.set(c.controlId, c === scale ? 'scale' : 'value')
  }
  return parts
}

/**
 * Jawaban deterministik untuk kolom IPK/GPA. `null` = bukan kolom IPK. `{ ask: true }` = tidak bisa dijawab jujur:
 * tanpa IPK di profil, skala kolom berbeda dari skala tersimpan (tidak dikonversi diam-diam), atau kolom menuntut nilai
 * akhir sedangkan gelarnya masih berjalan.
 *   - kolom angka (`type=number`, `inputmode` numerik): hanya nilainya ("3.79");
 *   - kolom teks: "3.79/4.00";
 *   - kolom hasil pemecahan `splitGpaControls` (`part`): kolom nilai hanya "3.79", kolom skala hanya "4.00".
 */
export function gpaQuestionOutcome(args: {
  kind: string
  inputType: string
  inputMode?: string
  /** Bagian IPK bila halaman memecahnya jadi dua kolom (lihat `splitGpaControls`). */
  part?: GpaPart
  /** Label pertanyaan (huruf biasa). */
  label: string
  /** Label, placeholder, dan teks bantuan kolom: tempat skala bisa disebut. */
  context: string
  gpa: GpaFacts | null
}): DegreeOutcome {
  if (args.kind !== 'text' && args.kind !== 'textarea') return null
  const normalized = args.label.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!GPA_QUESTION_RE.test(normalized) || /\bhigh school\b|\bsma\b|\bsmk\b/.test(normalized)) return null
  const gpa = args.gpa
  if (!gpa) return { ask: true }
  if (gpa.ongoing && FINAL_GPA_RE.test(normalized) && !INTERIM_OK_RE.test(normalized)) return { ask: true }
  const scales = statedScales(args.context)
  if (scales.some((s) => Math.abs(s - gpa.scale) > 1e-9)) return { ask: true }
  // STATUS UAT-018: SELESAI | unit+integrasi LOLOS (tests/extension-planner-gpa.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (Dealls BCA Digital IT QA Internship 09.25 WIB: IPK 3.79/4.00 dan tanggal lahir terisi, Dealls "Terdaftar", bukti vault 51) | BEKU: jangan ubah
  if (args.part === 'scale') return { answer: formatGpaScale(gpa.scale) }
  if (args.part === 'value') return { answer: gpa.value }
  const numeric = args.inputType === 'number' || args.inputMode === 'decimal' || args.inputMode === 'numeric'
  return { answer: numeric ? gpa.value : formatGpaText(gpa) }
}
