import { countryFromLocation } from './applicant-fallbacks.js'

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Pertanyaan pribadi yang terikat negara (UAT-049 / REQ-057): sponsor visa dan izin kerja. Kartunya hanya tampil di layar
 * persetujuan bila relevan, dan kartu yang tampil membawa alasannya. Fungsi murni: tanpa jaringan dan database.
 *
 * Kartu relevan bila salah satu benar:
 *   1. negara lowongan (kolom `location` baris `jobs`, atau frasa lokasi di deskripsi bila kolom itu tidak memuat negara)
 *      berbeda dari negara pelamar, atau negara pelamar belum terisi;
 *   2. deskripsi lowongan menyebut visa, izin kerja, sponsorship, hak bekerja, atau syarat kewarganegaraan.
 * Tanpa keduanya kartu dihilangkan, mis. pelamar Indonesia pada lowongan Indonesia (atau remote tanpa negara) tanpa
 * penyebutan di deskripsi.
 *
 * Hanya mengatur kartu pratinjau di layar persetujuan. Pertanyaan visa pada formulir portal yang sebenarnya tetap
 * ditanyakan agen ke pengguna seperti biasa (worker dan ekstensi tidak memakai berkas ini).
 */

/** Teks kartu sponsor visa di layar persetujuan. Dipakai approval-answers.service.ts dan penyaring kartu lama. */
export const VISA_SPONSORSHIP_QUESTION = 'Butuh sponsor visa?'

/** Teks kartu (`question`) yang terikat negara. Izin kerja belum punya kartu; tambahkan di sini bila kartunya dibuat. */
export const COUNTRY_BOUND_QUESTIONS: ReadonlySet<string> = new Set([VISA_SPONSORSHIP_QUESTION])

/** Kolom baris `jobs` yang dipakai. `workplace_type` ("remote" dan lain-lain) sengaja tidak dipakai: ia tidak memuat negara. */
export interface JobFacts {
  location?: unknown
  description?: unknown
}

export interface CountryBoundVerdict {
  relevant: boolean
  /** Alasan satu sampai dua kalimat untuk pengguna; hanya ada bila `relevant`. */
  reason?: string
}

type MentionKind = 'visa' | 'permit' | 'citizen'

const MENTION_LABEL: Record<MentionKind, string> = {
  visa: 'sponsor visa',
  permit: 'izin kerja',
  citizen: 'syarat kewarganegaraan',
}

/**
 * Frasa di deskripsi lowongan yang berarti pelamar harus punya izin tinggal atau kerja, atau butuh sponsor visa. Sengaja
 * tidak memakai kata tunggal: "Visa" (nama perusahaan), "sponsorship" (acara, beasiswa), dan "citizenship" (daftar
 * "tidak membeda-bedakan ... citizenship" di pernyataan kesetaraan kesempatan) muncul di lowongan yang tidak menanyakan visa.
 * Bentuk datanya diambil dari baris `jobs` production (4 Desember 2026): Anthropic, Agoda, Samsara, Datadog Jakarta,
 * Vidio, Nuansa Edukasi; lihat tests/country-bound-questions.test.ts.
 */
const MENTION_PATTERNS: Array<{ kind: MentionKind; re: RegExp; workIn?: true }> = [
  { kind: 'visa', re: /\bvisa[- ]sponsor(?:ship|ed|ing|s)?\b/gi },
  { kind: 'visa', re: /\bsponsor(?:s|ed|ing)?\s+(?:\w+\s+){0,2}?visas?\b/gi },
  { kind: 'visa', re: /\b(?:work|working|employment|residence)\s+visas?\b/gi },
  { kind: 'visa', re: /\bvisas?\s+(?:support|assistance|status|requirements?|application|eligibility|transfer)\b/gi },
  { kind: 'visa', re: /\b(?:relocation|visas?)\s+(?:and|or|&)\s+(?:relocation|visas?)\b/gi },
  { kind: 'visa', re: /\b(?:immigration|employment|work)\s+sponsorship\b/gi },
  { kind: 'visa', re: /\bsponsorship\b[^.\n]{0,30}\b(?:visa|work permit|immigration|employment)\b/gi },
  { kind: 'visa', re: /\bvisa\s+kerja\b/gi },
  { kind: 'permit', re: /\bwork(?:ing)?[- ]permits?\b/gi },
  { kind: 'permit', re: /\b(?:residence|residency|resident)\s+permits?\b/gi },
  { kind: 'permit', re: /\b(?:legal\s+)?right\s+to\s+work\b/gi },
  { kind: 'permit', re: /\b(?:work|employment)\s+authori[sz]ation\b/gi },
  // "authorized to work in <tempat>": tempatnya ditangkap (di luar kutipan) supaya "Eligible to work in Jakarta Selatan"
  // (syarat domisili di lowongan Decathlon Indonesia) tidak dihitung sebagai syarat izin kerja bagi pelamar Indonesia.
  {
    kind: 'permit',
    re: /\b(?:legally\s+)?(?:authori[sz]ed|permitted|eligible|entitled)\s+to\s+work\b(?=(?:\s+(?:in|within)\s+(?:the\s+)?([^.,;\n]{1,40}))?)/gi,
    workIn: true,
  },
  { kind: 'permit', re: /\bizin\s+(?:kerja|tinggal)\b/gi },
  { kind: 'permit', re: /\b(?:kitas|kitap)\b/gi },
  { kind: 'permit', re: /\b(?:tenaga\s+kerja|warga\s+negara)\s+asing\b/gi },
  { kind: 'citizen', re: /\bcitizens?\s+(?:or|and|\/)\s+(?:permanent\s+)?residents?\b/gi },
  { kind: 'citizen', re: /\bpermanent\s+residen(?:t|ts|cy)\b/gi },
  { kind: 'citizen', re: /\bmust\s+(?:be|hold)\s+(?:an?\s+)?(?:\w+\s+){0,2}?citizens?\b/gi },
  { kind: 'citizen', re: /\b(?:u\.s\.|us)\s+citizen(?:s|ship)?\b/gi },
  { kind: 'citizen', re: /\bcitizenship\s+(?:is\s+)?(?:required|requirements?)\b/gi },
]

export interface ImmigrationMention {
  kind: MentionKind
  /** Frasa persis dari deskripsi, spasi dirapikan dan dipotong 60 karakter. */
  quote: string
}

/**
 * Penyebutan visa, izin kerja, atau syarat kewarganegaraan paling awal di deskripsi; null bila tidak ada. Bila
 * `applicantCountry` diberikan, "authorized to work in <tempat>" yang tempatnya ada di negara pelamar dilewati: pelamar
 * itu tidak butuh izin di negaranya sendiri.
 */
export function findImmigrationMention(description: unknown, applicantCountry?: unknown): ImmigrationMention | null {
  if (typeof description !== 'string' || !description.trim()) return null
  const applicant = normalizeApplicantCountry(applicantCountry)
  let best: { index: number; kind: MentionKind; text: string } | null = null
  for (const { kind, re, workIn } of MENTION_PATTERNS) {
    for (const m of description.matchAll(re)) {
      if (workIn && applicant && m[1] && countryFromLocation(m[1].trim()) === applicant) continue
      if (best === null || m.index < best.index) best = { index: m.index, kind, text: m[0] }
      break
    }
  }
  if (!best) return null
  return { kind: best.kind, quote: best.text.replace(/\s+/g, ' ').trim().slice(0, 60) }
}

/** Kode negara bagian AS, hanya untuk bentuk "Kota, ST" di kolom lokasi ("San Francisco, CA"). */
const US_STATE_CODES = new Set(
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(
    ' '
  )
)

/** Bagian lokasi yang hanya penanda cara kerja, bukan tempat. */
const LOCATION_FILLER = /^(?:remote(?:[- ]friendly|[- ]first)?|hybrid|on[- ]?site|anywhere|worldwide|global|flexible|travel[- ]required|work from home|wfh)$/i

/** Nama negara yang terbaca dari satu bagian kolom lokasi, mis. "Remote - US" -> United States. */
function countriesInSegment(segment: string): string[] {
  const whole = countryFromLocation(segment)
  if (whole) return [whole]
  const out: string[] = []
  for (const raw of segment.split(/\s+[-–—]\s+|[,/()]/)) {
    const piece = raw.trim()
    if (!piece || LOCATION_FILLER.test(piece)) continue
    const c = countryFromLocation(piece)
    if (c && !out.includes(c)) out.push(c)
  }
  if (out.length === 0) {
    const state = /,\s*([A-Z]{2})\s*$/.exec(segment.trim())
    if (state && US_STATE_CODES.has(state[1])) out.push('United States')
  }
  return out
}

/**
 * Negara lowongan dari kolom `location` baris `jobs`. Lokasi bisa berisi beberapa tempat ("Remote, Canada; Remote, United
 * States", "San Francisco, CA | Seattle, WA") dan penanda cara kerja ("Indonesia, Remote"). Kosong bila tidak ada
 * negara yang pasti ("Remote", "Worldwide").
 */
export function countriesFromJobLocation(location: unknown): string[] {
  if (typeof location !== 'string') return []
  const out: string[] = []
  for (const segment of location.split(/[|;\n]+/)) {
    for (const c of countriesInSegment(segment.trim())) if (!out.includes(c)) out.push(c)
  }
  return out
}

/** Kata pembuka frasa "berbasis di / berlokasi di" dalam bahasa Inggris dan Indonesia. */
const LOCATION_TRIGGER =
  /\b(?:based|located|reside[sd]?|residing|residents?|living|live|hiring|candidates?|applicants?|eligible|berdomisili|domisili|berlokasi|penempatan|ditempatkan)\b[^.\n]{0,40}?\b(?:in|within|on|from|across|di)\b\s+([^.\n;:()]{1,60})/gi

/**
 * Negara dari frasa lokasi di deskripsi ("This role is remote-first and ideally based on the East Coast of the US" ->
 * United States). Dipakai hanya bila kolom `location` tidak memuat negara. Singkatan pendek ("US", "UK") hanya dihitung
 * bila ditulis huruf besar, supaya "us" (kata ganti) tidak dikira Amerika Serikat.
 */
export function countryFromDescription(description: unknown): { country: string; quote: string } | null {
  if (typeof description !== 'string' || !description.trim()) return null
  LOCATION_TRIGGER.lastIndex = 0
  for (const m of description.matchAll(LOCATION_TRIGGER)) {
    const words = m[1].split(/\s+/).map((w) => w.replace(/^[^\p{L}]+|[^\p{L}.]+$/gu, '')).filter(Boolean)
    for (let i = 0; i < words.length; i++) {
      for (let len = 3; len >= 1; len--) {
        const span = words.slice(i, i + len).join(' ')
        if (!span || (span.length <= 3 && span !== span.toUpperCase())) continue
        const c = countryFromLocation(span)
        if (c) return { country: c, quote: m[0].replace(/\s+/g, ' ').trim().slice(0, 80) }
      }
    }
  }
  return null
}

/** Negara pelamar dalam nama kanonik ("indonesia" -> "Indonesia"); null bila kosong atau bukan negara yang dikenal. */
export function normalizeApplicantCountry(country: unknown): string | null {
  if (typeof country !== 'string' || !country.trim()) return null
  return countryFromLocation(country.trim())
}

/** Daftar singkat untuk kalimat: "A", "A dan B", "A, B, dan C"; lebih dari tiga dipotong. */
function listCountries(countries: string[]): string {
  const shown = countries.slice(0, 3)
  if (shown.length === 1) return shown[0]
  return `${shown.slice(0, -1).join(', ')} dan ${shown[shown.length - 1]}`
}

/**
 * Apakah kartu yang terikat negara perlu tampil untuk lowongan ini, dan mengapa. `applicantCountry` adalah negara di
 * Pengaturan Otomasi atau diturunkan dari lokasi Profil (mergeProfileIntoSettings).
 */
export function explainCountryBound(job: JobFacts | null | undefined, applicantCountry: unknown): CountryBoundVerdict {
  const description = typeof job?.description === 'string' ? job.description : ''
  const applicant = normalizeApplicantCountry(applicantCountry)

  let jobCountries = countriesFromJobLocation(job?.location)
  let viaDescription: { country: string; quote: string } | null = null
  if (jobCountries.length === 0) {
    viaDescription = countryFromDescription(description)
    if (viaDescription) jobCountries = [viaDescription.country]
  }

  const reasons: string[] = []
  if (jobCountries.length > 0) {
    const where = listCountries(jobCountries)
    const sameCountry = applicant !== null && jobCountries.includes(applicant)
    if (!sameCountry) {
      const tail = applicant
        ? `, sedangkan negaramu ${applicant}.`
        : ', dan negaramu belum terisi di Profil atau Pengaturan Agen.'
      reasons.push(
        viaDescription
          ? `Ditanya karena deskripsi lowongan menyebut lokasi di ${where} ("${viaDescription.quote}")${tail}`
          : `Ditanya karena lowongan ini di ${where}${tail}`
      )
    }
  }

  const mention = findImmigrationMention(description, applicant)
  if (mention) {
    const text = `deskripsi lowongan menyebut ${MENTION_LABEL[mention.kind]} ("${mention.quote}")`
    reasons.push(reasons.length > 0 ? `Deskripsi lowongan juga menyebut ${MENTION_LABEL[mention.kind]} ("${mention.quote}").` : `Ditanya karena ${text}.`)
  }

  return reasons.length > 0 ? { relevant: true, reason: reasons.join(' ') } : { relevant: false }
}
