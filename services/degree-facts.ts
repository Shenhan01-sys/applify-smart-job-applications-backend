import { matchOptionStrict } from './option-match.js'

/**
 * Fakta pendidikan untuk pertanyaan formulir yang membedakan "sudah lulus" dari "sedang berjalan": jenjang gelar,
 * pilihan dropdown per jenjang, dan "pendidikan tertinggi yang diselesaikan". Semuanya deterministik. Yang tidak bisa
 * dijawab jujur dari data dikembalikan sebagai `{ ask: true }`, bukan ditebak.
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

/** Pertanyaan yang jelas menanyakan pendidikan tertinggi atau terakhir. */
const HIGHEST_EDUCATION_RE = /\b(?:highest|latest|last)\b[^?]{0,40}\b(?:education|degree|qualification|schooling)\b|pendidikan terakhir|jenjang terakhir|tingkat pendidikan terakhir/i
/** Bentuk longgar ("degree obtained"): hanya bila bukan pertanyaan tentang gelar pertama atau sarjana. */
const COMPLETED_EDUCATION_RE =
  /\b(?:education|degree|qualification)(?: level)? (?:completed|obtained|attained|earned|achieved)\b|\b(?:completed|obtained|attained|earned|achieved) (?:education|degree|qualification)\b/i
const FIRST_OR_BACHELOR_RE = /\b(?:first|bachelor\w*|undergrad\w*)\b/i

export type DegreeOutcome = { answer: string } | { ask: true } | null

/**
 * Jawaban deterministik untuk pertanyaan "pendidikan tertinggi yang diselesaikan": baris selesai terakhir, bukan gelar yang
 * sedang berjalan. `null` berarti bukan pertanyaan jenis ini. `{ ask: true }`: data tidak cukup, kolom ditanyakan ke pengguna.
 */
export function degreeQuestionOutcome(args: {
  kind: string
  label: string
  options: readonly string[]
  rows: readonly any[] | null | undefined
}): DegreeOutcome {
  const rows = Array.isArray(args.rows) ? args.rows : []
  const normalized = args.label.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim()
  const asksHighest = HIGHEST_EDUCATION_RE.test(normalized) || (COMPLETED_EDUCATION_RE.test(normalized) && !FIRST_OR_BACHELOR_RE.test(normalized))
  if (!asksHighest || (args.kind !== 'select' && args.kind !== 'radio' && args.kind !== 'text')) return null
  const row = highestCompletedEducation(rows)
  if (!row) return { ask: true }
  const degree = String(row.degree ?? '').trim()
  if (args.kind === 'text') return degree ? { answer: degree } : { ask: true }
  const option = degreeOptionFor(degree, args.options)
  return option ? { answer: option } : { ask: true }
}
