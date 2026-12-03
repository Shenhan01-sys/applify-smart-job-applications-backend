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

export interface ExperienceClaim {
  /** Teks seperti di naskah, mis. "16 months" atau "1 year 4 months". */
  text: string
  months: number
  index: number
}

export interface DeclaredYears {
  years: number
  source: 'settings' | 'profile'
}

/** Angka tahun yang masuk akal dari isian pengguna. Kosong, 0, negatif, bukan angka, atau di atas 60 = null. */
export function parseDeclaredYears(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value.trim().replace(',', '.')) : Number(value)
  return typeof value !== 'boolean' && value !== null && value !== undefined && Number.isFinite(n) && n > 0 && n <= 60 ? n : null
}

/**
 * Angka yang dinyatakan pengguna: nilai positif di Pengaturan Otomasi menang, lalu profiles.experience_years.
 * null bila keduanya kosong atau 0 (0 adalah nilai bawaan kolom, bukan jawaban pengguna).
 */
export function resolveDeclaredYears(settingsYears: unknown, profileYears: unknown): DeclaredYears | null {
  const fromSettings = parseDeclaredYears(settingsYears)
  if (fromSettings !== null) return { years: fromSettings, source: 'settings' }
  const fromProfile = parseDeclaredYears(profileYears)
  if (fromProfile !== null) return { years: fromProfile, source: 'profile' }
  return null
}

/** "3 years" / "1 year" / "2.5 years" untuk prompt berbahasa Inggris. */
export function yearsLabelEn(years: number): string {
  return `${years} year${years === 1 ? '' : 's'}`
}

/** "3 tahun" untuk catatan ke pengguna. */
export function yearsLabelId(years: number): string {
  return `${years} tahun`
}

/** Aturan prompt: angka tunggal, dan tidak ada angka lain. Bahasa Inggris karena prompt model berbahasa Inggris. */
export function experienceFigureRule(years: number): string {
  return `The candidate's total work experience is exactly ${yearsLabelEn(years)}, from the profile. If you say how long the candidate has worked, write only "${yearsLabelEn(years)}". Never write any other number of years or months of experience, never convert it into months, and never narrow it to one kind of role.`
}

const WORD_NUMBERS: Record<string, number> = {
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10, sebelas: 11,
  'dua belas': 12, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12,
}
const NUMBER_ALT = `\\d+(?:[.,]\\d+)?|dua belas|${Object.keys(WORD_NUMBERS).filter((k) => k !== 'dua belas').join('|')}`
const DURATION_RE = new RegExp(
  `(?<![\\p{L}\\p{N}.,])(${NUMBER_ALT})[\\s-]*\\+?[\\s-]*(tahun|thn|years?|yrs?|bulan|bln|months?|mos?)(?![\\p{L}\\p{N}])|\\b(setahun|sebulan)\\b`,
  'giu',
)
const YEAR_UNIT = /^(?:tahun|thn|year|yr)/i

// Durasi hanya dihitung sebagai klaim lama pengalaman bila kalimatnya menyebut pengalaman. "selama 4 tahun kuliah" atau
// "magang 6 bulan" tanpa kata itu adalah hal lain.
const EXPERIENCE_WORD = /experience|experienced|pengalaman|berpengalaman/i
const EDUCATION_WORD = /kuliah|studi|study|studying|studied|pendidikan|sarjana|degree|bootcamp|kursus|course|pelatihan|training|semester|sekolah|school/i
// STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure.test.ts) | E2E BELUM
// Durasi yang menempel pada satu peran ("6-month internship", "magang 6 bulan", "internship of 6 months") adalah lama
// peran itu, bukan total pengalaman. Tanpa ini, surat untuk lowongan magang (kasus Artra) ikut ditandai dan kalimatnya dihapus.
const ROLE_AFTER = /^[\s-]*(?:long\s+|paid\s+|unpaid\s+|full[\s-]time\s+|part[\s-]time\s+)?(?:internships?|interns?\b|contracts?|programs?|programmes?|placements?|projects?|roles?|positions?|assignments?|leave|magang|kontrak|proyek|program|cuti|penempatan)/i
const ROLE_BEFORE = /(?:internships?|interns?|contracts?|programs?|programmes?|placements?|projects?|roles?|positions?|assignments?|leave|magang|kontrak|proyek|cuti|penempatan)\s+(?:of\s+|for\s+|lasting\s+|selama\s+|sekitar\s+)?(?:about\s+|around\s+)?$/i

interface RawDuration {
  start: number
  end: number
  months: number
  isYear: boolean
  isMonth: boolean
}

function rawDurations(text: string): RawDuration[] {
  const out: RawDuration[] = []
  for (const m of text.matchAll(DURATION_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (m[3]) {
      const year = m[3].toLowerCase() === 'setahun'
      out.push({ start, end, months: year ? 12 : 1, isYear: year, isMonth: !year })
      continue
    }
    const key = m[1].toLowerCase()
    const n = key in WORD_NUMBERS ? WORD_NUMBERS[key] : Number(key.replace(',', '.'))
    if (!Number.isFinite(n) || n <= 0) continue
    const isYear = YEAR_UNIT.test(m[2])
    out.push({ start, end, months: isYear ? Math.round(n * 12) : n, isYear, isMonth: !isYear })
  }
  return out
}

/** "1 year 4 months", "1 tahun dan 4 bulan": tahun lalu bulan di dekatnya dijadikan satu durasi. */
function mergeYearMonth(items: RawDuration[], text: string): RawDuration[] {
  const out: RawDuration[] = []
  for (const cur of items) {
    const prev = out[out.length - 1]
    if (prev && prev.isYear && !prev.isMonth && cur.isMonth && /^\s*(?:and|dan|&|,)?\s*$/i.test(text.slice(prev.end, cur.start))) {
      out[out.length - 1] = { start: prev.start, end: cur.end, months: prev.months + cur.months, isYear: false, isMonth: false }
    } else {
      out.push(cur)
    }
  }
  return out
}

/** Bagian kalimat di sekitar klaim, supaya kata "experience" atau "kuliah" dari kalimat lain tidak ikut menentukan. */
function sentenceWindow(text: string, start: number, end: number, reach = 50): string {
  let from = Math.max(0, start - reach)
  let to = Math.min(text.length, end + reach)
  const before = text.slice(from, start)
  const cut = [...before.matchAll(/[.!?](?=\s)|\n/g)].pop()
  if (cut) from += (cut.index ?? 0) + 1
  const after = text.slice(end, to)
  const stop = after.search(/[.!?](?=\s|$)|\n/)
  if (stop >= 0) to = end + stop
  return text.slice(from, to)
}

/** Durasi yang menempel pada kata pengalaman, dalam bulan. "16 months (1 year 4 months) of technical experience" menghasilkan 16 dan 16. */
export function extractExperienceClaims(text: string): ExperienceClaim[] {
  const source = String(text ?? '')
  const out: ExperienceClaim[] = []
  for (const d of mergeYearMonth(rawDurations(source), source)) {
    if (d.months <= 0) continue
    if (ROLE_AFTER.test(source.slice(d.end, d.end + 40)) || ROLE_BEFORE.test(source.slice(Math.max(0, d.start - 40), d.start))) continue
    const around = sentenceWindow(source, d.start, d.end)
    if (!EXPERIENCE_WORD.test(around) || EDUCATION_WORD.test(around)) continue
    out.push({ text: source.slice(d.start, d.end).trim(), months: d.months, index: d.start })
  }
  return out
}

/** Klaim lama pengalaman yang nilainya berbeda dari angka profil. Kosong bila teks konsisten (atau tidak menyebut durasi). */
export function findExperienceMismatches(text: string, years: number): ExperienceClaim[] {
  const expected = Math.round(years * 12)
  return extractExperienceClaims(text).filter((c) => c.months !== expected)
}

/** Catatan untuk pengguna (Bahasa Indonesia): angka mana yang berbeda dan angka profil yang benar. */
export function experienceMismatchNote(claims: ExperienceClaim[], years: number, where: string): string {
  const shown = [...new Set(claims.map((c) => `"${c.text}"`))].slice(0, 4).join(', ')
  return `${where} menyebut lama pengalaman ${shown}, sedangkan profilmu mencatat ${yearsLabelId(years)}. Periksa dan samakan angkanya sebelum menyetujui.`
}
