import { matchOptionStrict } from './option-match.js'

// STATUS UAT-053: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
//
// Masa pemberitahuan (notice period) dari kolom `user_automation_settings.notice_period` (hari), satu aturan untuk pengisi formulir server
// (`form-autofill.service.ts`) dan perencana ekstensi (`extension-planner.ts`). Semantik UAT-051: 0 yang tersimpan berarti bisa mulai
// langsung ("Immediately"); null atau kosong berarti belum diisi dan jawabannya dibiarkan untuk pengguna.
// UAT-053 (Dealls, PT Artra Intra Teknologi, 3 Des 2026): perencana ekstensi tidak punya aturan ini, jadi pertanyaan "Berapa lama masa
// pemberitahuan (notice period) Anda di perusahaan saat ini?" tidak terjawab walau notice_period tersimpan 0.

/**
 * Masa pemberitahuan dalam hari dari kolom `notice_period`. Beda dengan positiveSettingNumber: 0 yang tersimpan
 * berarti bisa mulai langsung (petunjuk di Profil: "Isi 0 bila bisa langsung"), jadi 0 dikembalikan sebagai 0.
 * Belum diisi (null): kosong, null, teks kosong, bukan angka, tak terhingga, dan negatif.
 */
export function noticePeriodDays(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = typeof value === 'number' ? value : Number(value.trim())
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Jawaban teks bebas untuk masa pemberitahuan 0. Pilihan select atau radio dicocokkan lewat option-match (alias Immediate, Segera, Langsung). */
export const IMMEDIATE_NOTICE_ANSWER = 'Immediately'

/** Label yang menyebut satuan: jawabannya angka (0), bukan kata. */
export const NOTICE_UNIT_LABEL = /\b(?:days?|weeks?|months?|hari|minggu|bulan)\b/i

// STATUS UAT-053: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// Dealls (PT Artra Intra Teknologi): kolom "Berapa lama masa pemberitahuan ..." bertipe teks tetapi hanya menerima angka ("Please input
// in numbers/decimals only." untuk "Bisa segera"). Pertanyaan LAMA ("berapa lama", "how long", "how much notice", "length of") dengan
// notice_period 0 dijawab "0": angka sah di kolom teks bebas maupun kolom berangka. Pertanyaan KAPAN bisa mulai atau ketersediaan
// tetap dijawab "Immediately".
const HOW_LONG_RE = /\bberapa\s+lama\b|\blama\s+masa\b|\bhow\s+long\b|\bhow\s+much\s+notice\b|\blength\s+of\b|\bdurasi\b|\bhow\s+many\s+(?:days|weeks|months)\b|\bberapa\s+(?:hari|minggu|bulan)\b/i
const WHEN_AVAILABLE_RE = /\bkapan\b|\bwhen\b|\bavailab\w*|\bketersediaan\b|\bbisa\s+mulai\b|\bstart\w*\b|\bmulai\b|\bjoin\w*\b|\bbergabung\b|\bearliest\b/i
/** true bila label menanyakan berapa lama masa pemberitahuannya (bukan kapan bisa mulai). */
export const asksNoticeLength = (label: unknown): boolean => {
  const text = typeof label === 'string' ? label : ''
  return HOW_LONG_RE.test(text) && !WHEN_AVAILABLE_RE.test(text)
}

/** Pertanyaan masa pemberitahuan. "Availability to start" dan "kapan bisa mulai" sengaja bukan: itu tanggal, bukan masa pemberitahuan. */
const NOTICE_QUESTION_RE =
  /\bnotice\s*period\b|\bmasa\s+pemberitahuan\b|\bperiode\s+pemberitahuan\b|\bmasa\s+notice\b|\bhow\s+much\s+notice\b|\blength\s+of\s+(?:your\s+)?notice\b/i
export const isNoticePeriodQuestion = (label: unknown): boolean => typeof label === 'string' && NOTICE_QUESTION_RE.test(label)

const DAYS_PER_UNIT: Record<string, number> = { day: 1, days: 1, hari: 1, week: 7, weeks: 7, minggu: 7, month: 30, months: 30, bulan: 30 }
const UNIT = '(days?|hari|weeks?|minggu|months?|bulan)'
const asDays = (n: string, unit: string): number => Number(n.replace(',', '.')) * (DAYS_PER_UNIT[unit.toLowerCase()] ?? 1)

/** Pilihan yang menyatakan "langsung": Immediately, ASAP, Segera, tanpa notice. Pilihan yang menyangkal ("not immediately", "tidak bisa langsung") bukan. */
const IMMEDIATE_OPTION_RE = /\b(?:immediate(?:ly)?|asap|as soon as possible|right away|segera|langsung|no notice|tanpa notice|none|nol|0)\b/i
const NEGATED_OPTION_RE = /\b(?:not|cannot|can't|tidak|belum|bukan)\b/i
/** Pilihan batas atas satu satuan ("< 1 Month", "Less than 1 week", "Kurang dari 1 bulan"): 0 hari termasuk di dalamnya. */
const UNDER_ONE_RE = new RegExp(`^(?:<|<=|less than|under|kurang dari)\\s*1\\s*${UNIT}\\b`, 'i')

/** Selang hari yang dinyatakan satu pilihan ("1-3 months", "< 1 Month", "> 1 Month", "3+ months", "30 days"), atau null bila bukan bentuk itu. */
function optionInterval(option: string): { lo: number; hi: number; exact: boolean } | null {
  const t = option.toLowerCase().replace(/\s+/g, ' ').trim()
  let m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*(?:-|–|to|sampai|s/d)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: asDays(m[1], m[3]), hi: asDays(m[2], m[3]), exact: false }
  m = new RegExp(`^(?:<|less than|under|kurang dari)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: 0, hi: asDays(m[1], m[2]) - 1, exact: false }
  m = new RegExp(`^(?:<=|up to|max(?:imum)?)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: 0, hi: asDays(m[1], m[2]), exact: false }
  m = new RegExp(`^(?:>|more than|over|lebih dari)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: asDays(m[1], m[2]) + 1, hi: Infinity, exact: false }
  m = new RegExp(`^(?:>=|at least|minimal)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: asDays(m[1], m[2]), hi: Infinity, exact: false }
  m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*\\+\\s*${UNIT}$`).exec(t)
  if (m) return { lo: asDays(m[1], m[2]), hi: Infinity, exact: false }
  m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  if (m) return { lo: asDays(m[1], m[2]), hi: asDays(m[1], m[2]), exact: true }
  return null
}

/** Pilihan untuk 0 hari: padanan Immediately dan "0" (option-match), lalu satu-satunya pilihan "langsung" ("Can join ASAP", "Bisa segera"), lalu satu-satunya batas bawah ("< 1 Month"). */
function pickForZero(options: string[]): { value: string; confidence: number } | null {
  for (const candidate of [IMMEDIATE_NOTICE_ANSWER, '0 days', '0 hari', '0']) {
    const hit = matchOptionStrict(candidate, options)
    if (hit) return { value: hit, confidence: 0.9 }
  }
  const immediate = options.filter((o) => IMMEDIATE_OPTION_RE.test(o) && !NEGATED_OPTION_RE.test(o))
  if (immediate.length === 1) return { value: immediate[0], confidence: 0.9 }
  if (immediate.length > 1) return null
  const under = options.filter((o) => UNDER_ONE_RE.test(o.trim()))
  return under.length === 1 ? { value: under[0], confidence: 0.8 } : null
}

/** Pilihan untuk hari positif: padanan teks persis ("30 days", "1 month", "2 weeks"), lalu satu-satunya pilihan yang selangnya memuat hari itu. */
function pickForDays(options: string[], days: number): { value: string; confidence: number } | null {
  const candidates = [`${days} days`, `${days} hari`, String(days)]
  if (days % 30 === 0) candidates.push(`${days / 30} month`, `${days / 30} months`, `${days / 30} bulan`)
  if (days % 7 === 0) candidates.push(`${days / 7} week`, `${days / 7} weeks`, `${days / 7} minggu`)
  for (const candidate of candidates) {
    const hit = matchOptionStrict(candidate, options)
    if (hit) return { value: hit, confidence: 0.9 }
  }
  const inside = options.filter((o) => {
    const iv = optionInterval(o.trim())
    return iv !== null && days >= iv.lo && days <= iv.hi
  })
  return inside.length === 1 ? { value: inside[0], confidence: 0.85 } : null
}

export interface NoticeField {
  type?: string
  options?: string[]
  /** Kolom teks tanpa satuan di label dijawab dengan satuan ("30 days"), bukan angka polos. Bawaan: angka polos (pengisi formulir server). */
  phraseWhenUnitless?: boolean
}

/**
 * Jawaban masa pemberitahuan dari `notice_period`. Belum diisi: kosong, keyakinan 0 (pengguna ditanya). 0: select atau radio memilih
 * pilihan "langsung" (tanpa padanan: kosong), teks bebas "Immediately", isian berangka atau bersatuan "0". Hari positif: pilihan yang
 * cocok, atau angka dalam satuan yang ditanyakan (bulan dibulatkan ke bawah; satuan yang jatuh ke 0 dibiarkan kosong untuk pengguna).
 */
export function noticePeriodAnswer(label: string, noticePeriod: unknown, field: NoticeField = {}): { value: string; confidence: number } {
  const days = noticePeriodDays(noticePeriod)
  const empty = { value: '', confidence: 0 }
  if (days === null) return empty
  const lower = String(label ?? '').toLowerCase()
  const options = Array.isArray(field.options) ? field.options.filter((o) => typeof o === 'string' && o.trim() !== '') : []
  if (days === 0) {
    if (options.length > 0) return pickForZero(options) ?? empty
    const numeric = NOTICE_UNIT_LABEL.test(lower) || String(field.type) === 'number' || asksNoticeLength(lower)
    return { value: numeric ? '0' : IMMEDIATE_NOTICE_ANSWER, confidence: 0.9 }
  }
  if (options.length > 0) return pickForDays(options, days) ?? empty
  const unit = lower.includes('month') || lower.includes('bulan') ? 'month' : lower.includes('week') || lower.includes('minggu') ? 'week' : 'day'
  const inUnit = unit === 'month' ? Math.floor(days / 30) : unit === 'week' ? Math.floor(days / 7) : days
  if (inUnit <= 0) return empty
  const hasUnitInLabel = NOTICE_UNIT_LABEL.test(lower)
  if (field.phraseWhenUnitless && !hasUnitInLabel && String(field.type) !== 'number') {
    const indonesian = /\b(?:berapa|lama|masa|anda|kamu|saat ini|pemberitahuan)\b/.test(lower)
    return { value: indonesian ? `${days} hari` : `${days} days`, confidence: 0.9 }
  }
  return { value: String(inUnit), confidence: 0.9 }
}
