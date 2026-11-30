import { educationYear } from './degree-facts.js'

/**
 * Baris profil untuk bagian berulang di formulir lamaran yang diisi lewat tombol "+ Add" (Workable: Education dan
 * Experience). Ekstensi meminta bagian yang kosong di halaman (`repeatableSections` di badan `plan-form`), backend
 * membalas dengan baris dari tabel `education` dan `work_experiences`. Tidak ada AI di jalur ini dan tidak ada nilai
 * karangan: hanya baris yang ada, tanggal yang tidak lengkap dikirim sebagai `YYYY` (atau `null`), bukan ditebak.
 *
 * Bentuknya harus sama dengan `extension/src/lib/repeatableSections.ts`.
 */

export const REPEATABLE_SECTION_NAMES = ['education', 'experience'] as const
export type RepeatableSectionName = (typeof REPEATABLE_SECTION_NAMES)[number]

/** Paling banyak baris per bagian dalam satu jawaban. Sama dengan `MAX_SECTION_ENTRIES` di ekstensi. */
export const MAX_REPEATABLE_ENTRIES = 3

export interface RepeatableEducationEntry {
  institution: string
  degree: string
  fieldOfStudy: string
  /** `YYYY` (profil hanya menyimpan tahun) atau null. */
  startDate: string | null
  endDate: string | null
}

export interface RepeatableExperienceEntry {
  title: string
  company: string
  description: string
  /** `YYYY-MM` atau null. */
  startDate: string | null
  endDate: string | null
  current: boolean
}

export interface RepeatableSections {
  education?: RepeatableEducationEntry[]
  experience?: RepeatableExperienceEntry[]
}

const MAX_FIELD = 255
const MAX_DESCRIPTION = 1500

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g

const line = (raw: unknown, max: number): string =>
  typeof raw === 'string' ? raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''

const text = (raw: unknown, max: number): string =>
  typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_RE, ' ').trim().slice(0, max) : ''

/** Nama bagian yang diminta ekstensi: hanya yang dikenal, tanpa duplikat. Selain array menghasilkan daftar kosong. */
export function sanitizeRequestedSections(raw: unknown): RepeatableSectionName[] {
  if (!Array.isArray(raw)) return []
  return REPEATABLE_SECTION_NAMES.filter((name) => raw.includes(name))
}

/** Kolom `date` (`YYYY-MM-DD`) -> `YYYY-MM`; null bila kosong atau bukan tanggal. Tanggal impor hanya-tahun sudah `YYYY-01-01`. */
function monthOf(raw: unknown): string | null {
  const m = typeof raw === 'string' ? /^(\d{4})-(\d{2})/.exec(raw.trim()) : null
  if (!m) return null
  const month = Number(m[2])
  return month >= 1 && month <= 12 ? `${m[1]}-${m[2]}` : null
}

function educationEntries(rows: any[]): RepeatableEducationEntry[] {
  const out: RepeatableEducationEntry[] = []
  for (const r of rows) {
    const institution = line(r?.institution, MAX_FIELD)
    if (!institution) continue
    const start = educationYear(r?.start_year)
    // Baris yang masih berjalan: `end_year` hanya perkiraan lulus, bukan tanggal berakhir, jadi tidak dikirim.
    const end = r?.is_current === true ? 0 : educationYear(r?.end_year)
    out.push({
      institution,
      degree: line(r?.degree, MAX_FIELD),
      fieldOfStudy: line(r?.field_of_study, MAX_FIELD),
      startDate: start ? String(start) : null,
      endDate: end ? String(end) : null,
    })
    if (out.length >= MAX_REPEATABLE_ENTRIES) break
  }
  return out
}

/** Peran yang sedang dijalani lebih dulu, lalu tanggal mulai terbaru. Baris tanpa posisi dilewati (kolom wajib di formulir). */
function experienceEntries(rows: any[]): RepeatableExperienceEntry[] {
  const usable = rows.filter((r) => r && line(r.role_title, MAX_FIELD))
  const isCurrent = (r: any): boolean => r.is_current === true
  usable.sort((a, b) => {
    if (isCurrent(a) !== isCurrent(b)) return isCurrent(a) ? -1 : 1
    return String(b.start_date ?? '').localeCompare(String(a.start_date ?? ''))
  })
  return usable.slice(0, MAX_REPEATABLE_ENTRIES).map((r) => {
    // Masih menjabat hanya bila `is_current` bernilai true. Tanggal berakhir yang kosong tidak dianggap klaim masih bekerja.
    const current = isCurrent(r)
    return {
      title: line(r.role_title, MAX_FIELD),
      company: line(r.company_name, MAX_FIELD),
      description: text(r.description, MAX_DESCRIPTION),
      startDate: monthOf(r.start_date),
      endDate: current ? null : monthOf(r.end_date),
      current,
    }
  })
}

/**
 * Baris untuk bagian yang diminta. `educationRows` sudah terurut oleh pemanggil (`orderedEducation`: yang sedang
 * berjalan dan terbaru lebih dulu). Bagian tanpa baris dihilangkan, jadi `{}` berarti tidak ada yang bisa diisi.
 */
export function buildRepeatableSections(args: {
  requested: readonly RepeatableSectionName[]
  workRows: unknown
  educationRows: unknown
}): RepeatableSections {
  const out: RepeatableSections = {}
  if (args.requested.includes('education') && Array.isArray(args.educationRows)) {
    const education = educationEntries(args.educationRows)
    if (education.length > 0) out.education = education
  }
  if (args.requested.includes('experience') && Array.isArray(args.workRows)) {
    const experience = experienceEntries(args.workRows)
    if (experience.length > 0) out.experience = experience
  }
  return out
}
