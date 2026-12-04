import {
  formAutofillService,
  noticePeriodDays,
  positiveSettingNumber,
  type FillResult,
  type FormContext,
  type FormField,
} from './form-autofill.service.js'
import { buildAchievementLines } from './profile-context.js'
import { buildClaimFacts, educationPromptLines, withCanonicalAchievementYears, type ClaimFacts } from './claim-guards.js'
import { deriveExperienceYears } from './experience-years.js'
import { experienceMismatchNote, findExperienceMismatches, parseDeclaredYears, resolveDeclaredYears } from './experience-figure.js'
import {
  UNCONFIRMED_DEFAULT_CONFIDENCE,
  cityFromLocation,
  countryFromLocation,
  isUnconfirmedVisaDefault,
} from './applicant-fallbacks.js'
import { VISA_SPONSORSHIP_QUESTION, explainCountryBound, type JobFacts } from './country-bound-questions.js'

/** Kolom numerik Pengaturan Otomasi yang nilainya harus positif agar dianggap sudah diisi. */
// STATUS UAT-051: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// notice_period tidak lagi di sini: 0 yang tersimpan berarti bisa mulai langsung (noticePeriodDays), bukan "belum diisi".
const POSITIVE_NUMBER_REQUIRES = new Set(['desired_salary', 'current_ctc'])

/** Kolom numerik Pengaturan Otomasi yang belum diisi: gaji 0 atau kosong, masa pemberitahuan kosong (0 adalah jawaban sah). */
function isUnsetNumber(key: string, value: unknown): boolean {
  if (key === 'notice_period') return noticePeriodDays(value) === null
  return POSITIVE_NUMBER_REQUIRES.has(key) && positiveSettingNumber(value) === null
}

/**
 * Jawaban formulir standar yang disiapkan agen untuk satu lamaran, lengkap dengan skor keyakinan, supaya
 * layar persetujuan bisa menandai yang perlu dicek pengguna. Nilainya berasal dari
 * FormAutofillService.fillField, jalur pengisian yang sama dengan POST /api/ai/fill-form:
 *   - source 'rule'    : dicocokkan dengan aturan tetap dari Pengaturan Otomasi (keyakinan 0,7 sampai 0,99)
 *   - source 'ai'      : ditulis AI (keyakinan 0,75), selalu ditandai untuk dicek
 *   - source 'default' : tidak ada data atau AI gagal (keyakinan 0,3), wajib dicek
 *
 * Ini daftar pertanyaan standar, bukan isi formulir portal yang sebenarnya: formulir hanya terbaca saat
 * worker membukanya, setelah persetujuan. Pengisian nyata tetap dilakukan worker (worker/src/lib/ai.ts).
 */

// STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
// 'user': jawaban yang ditulis atau disunting pengguna sendiri di kartu persetujuan (services/approval-answer-edit.ts).
export type AnswerSource = FillResult['source'] | 'profile' | 'user'
export type ConfidenceLevel = 'high' | 'medium' | 'low'

export interface ApprovalAnswer {
  question: string
  answer: string
  /** 0..1 */
  confidence: number
  needs_review: boolean
  source: AnswerSource
  /** Catatan untuk pengguna di kartu persetujuan (mis. angka pengalaman yang berbeda dari profil). Hanya diisi server. */
  note?: string
  /**
   * Alasan kartu pribadi yang terikat negara (sponsor visa) ditanyakan untuk lowongan ini (UAT-049). Tidak disimpan di
   * approval_requests.answers: dihitung saat dibaca (explainCountryBoundCards), karena penyegaran kartu saat dibaca
   * membangun ulang kartu berbasis pengaturan tanpa kolom ini. Hanya diisi server.
   */
  reason?: string
}

/** Batas tampilan: di atas 0,8 tinggi; 0,5 sampai 0,8 sedang; di bawah 0,5 rendah. */
export const CONFIDENCE_HIGH_ABOVE = 0.8
export const CONFIDENCE_LOW_BELOW = 0.5

export function confidenceLevel(confidence: number): ConfidenceLevel {
  if (!(confidence >= 0)) return 'low'
  if (confidence > CONFIDENCE_HIGH_ABOVE) return 'high'
  if (confidence < CONFIDENCE_LOW_BELOW) return 'low'
  return 'medium'
}

interface StandardQuestion {
  /** teks yang dilihat pengguna */
  display: string
  field: FormField
  /** kunci user_automation_settings yang harus terisi ('email' = email akun); bila kosong jawaban ditandai belum ada data */
  requires?: string
  /** Fakta pribadi yang terikat negara (sponsor visa): kartunya hanya dibuat bila relevan untuk lowongan ini (UAT-049). */
  countryBound?: true
}

/** Pertanyaan baku yang jawabannya menjadi satu angka lama pengalaman bagi semua teks lamaran (BL-017). */
export const EXPERIENCE_QUESTION = 'Total pengalaman kerja (tahun)'

/** Teks kartu negara pelamar. Alasan kartu terikat negara memakai jawabannya (approval-card-reasons.ts). */
export const COUNTRY_QUESTION = 'Negara'

/** Lowongan dan pelamar yang menentukan kartu terikat negara mana yang ikut (UAT-049). */
export interface CountryBoundContext {
  job: JobFacts
  /** Negara pelamar (Pengaturan Otomasi, atau diturunkan dari lokasi Profil lewat mergeProfileIntoSettings). */
  applicantCountry: unknown
}

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Daftar kartu standar. Tanpa `ctx` semua kartu dikembalikan: dipakai penyegaran kartu tersimpan
 * (refreshApprovalAnswers), yang hanya menghitung ulang kartu yang sudah ada dan tidak pernah menambah kartu. Dengan
 * `ctx` (pembuatan persetujuan) kartu terikat negara yang tidak relevan untuk lowongan ini dibuang (UAT-049): pelamar
 * Indonesia pada lowongan Indonesia tidak ditanya "Butuh sponsor visa?" tanpa sebab.
 */
export function standardQuestions(company: string, ctx?: CountryBoundContext): StandardQuestion[] {
  const all = allStandardQuestions(company)
  if (!ctx) return all
  const bound = explainCountryBound(ctx.job, ctx.applicantCountry)
  return bound.relevant ? all : all.filter((q) => !q.countryBound)
}

function allStandardQuestions(company: string): StandardQuestion[] {
  return [
    { display: 'Nama lengkap', field: { type: 'text', label: 'Full name' }, requires: 'first_name' },
    { display: 'Email', field: { type: 'text', label: 'Email' }, requires: 'email' },
    { display: 'Nomor telepon', field: { type: 'text', label: 'Phone number' }, requires: 'phone_number' },
    { display: 'Kota domisili', field: { type: 'text', label: 'Current city' }, requires: 'current_city' },
    { display: COUNTRY_QUESTION, field: { type: 'text', label: 'Country' }, requires: 'country' },
    {
      display: EXPERIENCE_QUESTION,
      field: { type: 'text', label: 'Total years of experience' },
      requires: 'years_of_experience',
    },
    { display: 'Ekspektasi gaji', field: { type: 'text', label: 'Expected salary' }, requires: 'desired_salary' },
    {
      display: 'Masa pemberitahuan (notice period)',
      field: { type: 'text', label: 'Notice period' },
      requires: 'notice_period',
    },
    {
      display: VISA_SPONSORSHIP_QUESTION,
      field: { type: 'radio', label: 'Do you require visa sponsorship?', options: ['Yes', 'No'] },
      requires: 'require_visa',
      countryBound: true,
    },
    { display: 'Profil LinkedIn', field: { type: 'text', label: 'LinkedIn profile URL' }, requires: 'linkedin_url' },
    {
      // Nama perusahaan sengaja tidak masuk label: label dicocokkan dengan aturan kata kunci, dan nama
      // seperti "GoPay" atau "Real Estate" akan memicu aturan gaji atau provinsi. Perusahaan ada di prompt AI
      // lewat deskripsi lowongan.
      display: `Mengapa tertarik pada posisi ini di ${company || 'perusahaan ini'}?`,
      field: { type: 'textarea', label: 'Why are you interested in this role?' },
    },
  ]
}

const asText = (v: FillResult['value']): string => {
  if (Array.isArray(v)) return v.join(', ')
  if (typeof v === 'boolean') return v ? 'Ya' : 'Tidak'
  return v == null ? '' : String(v)
}

export type Filler = (field: FormField, ctx: FormContext) => Promise<FillResult>

export interface AnswerInput {
  settings: Record<string, any>
  /** `achievements`: baris penghargaan dan publikasi (buildAchievementLines). Hanya dipakai untuk jawaban AI teks panjang. */
  profile: {
    email?: string | null
    skills?: string[]
    achievements?: string[]
    /** Bahasa dengan tingkat, IPK, dan tahun penghargaan (claim-guards.ts), untuk penjaga klaim jawaban AI teks panjang. */
    claimFacts?: ClaimFacts
    /** Baris pendidikan untuk prompt jawaban AI (memuat IPK dan status studi). */
    educationLines?: string[]
  }
  job: { title: string; company: string; description: string; location?: string | null }
  /** Baris `profiles` pengguna. Dipakai hanya untuk kolom Pengaturan Otomasi yang kosong. */
  profileRow?: Record<string, any> | null
  /** Baris `work_experiences` (start_date, end_date, is_current). Dasar tahun pengalaman bila kolom lain kosong atau 0. */
  workExperiences?: Array<Record<string, any>> | null
  /** Jam yang dipakai menghitung peran yang masih berjalan. Hanya tes yang mengisi ini. */
  now?: Date
}

/** Keyakinan jawaban yang diambil dari Profil. Kota diturunkan dari teks lokasi bebas, jadi hanya "sedang". */
const PROFILE_CONFIDENCE: Record<string, number> = {
  first_name: 0.85,
  phone_number: 0.85,
  linkedin_url: 0.85,
  years_of_experience: 0.85,
  current_city: 0.75,
  // Negara diturunkan dari teks lokasi (nama negara, atau provinsi/kota Indonesia yang dikenal), bukan diketik pengguna: "sedang".
  country: 0.7,
}

/** Tahun pengalaman yang dihitung dari tanggal riwayat kerja: hasil hitungan, jadi selalu "sedang" dan dicek pengguna. */
export const DERIVED_YEARS_CONFIDENCE = 0.7
/** Tahun pengalaman 0 padahal profil punya riwayat kerja: hampir pasti salah, jadi "rendah". */
export const CONTRADICTED_YEARS_CONFIDENCE = 0.4

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * Lengkapi Pengaturan Otomasi dengan data Profil (`profiles`) untuk kolom yang kosong. Kolom yang sudah
 * diisi di Pengaturan Otomasi selalu menang. Mengembalikan pengaturan gabungan dan kunci yang berasal dari Profil.
 *   full_name -> first_name + last_name (kata pertama = nama depan, sisanya = nama belakang)
 *   phone -> phone_number, linkedin_url -> linkedin_url, portfolio_url -> website
 *   location -> current_city (bagian sebelum koma pertama; "Yogyakarta, Indonesia" -> "Yogyakarta"; lokasi yang hanya
 *   berisi nama negara tidak menjadi kota)
 *   location -> country, bila bagian terakhirnya nama negara yang dikenal ("Yogyakarta, Indonesia" -> "Indonesia"),
 *   atau bila tidak ada nama negara dan salah satu bagiannya provinsi atau kota Indonesia yang dikenal ("Daerah
 *   Istimewa Yogyakarta" -> "Indonesia"). Kota atau provinsi lain tidak ditebak menjadi negara (applicant-fallbacks.ts)
 *   experience_years -> years_of_experience, hanya bila > 0 (0 adalah nilai bawaan kolom, bukan jawaban pengguna)
 *   tahun pengalaman kosong atau 0 di keduanya -> dihitung dari work_experiences (periode digabung, peran berjalan
 *   sampai hari ini, dibulatkan ke bawah). Kuncinya masuk `derived`; jawabannya diberi keyakinan sedang.
 *
 * Nilai "0" di Pengaturan Otomasi diperlakukan sebagai belum diisi, sama seperti 0 di profil: itu nilai bawaan,
 * dan menjawab 0 tahun dengan yakin padahal ada riwayat kerja menyesatkan (uji klik produksi 20 November 2026).
 */
export function mergeProfileIntoSettings(
  settings: Record<string, any> | null | undefined,
  profileRow: Record<string, any> | null | undefined,
  workExperiences?: Array<Record<string, any>> | null,
  now: Date = new Date()
): { settings: Record<string, any>; fromProfile: Set<string>; derived: Set<string> } {
  const merged: Record<string, any> = { ...(settings ?? {}) }
  const fromProfile = new Set<string>()
  const derived = new Set<string>()
  const yearsFromProfile = Number(profileRow?.experience_years)
  const yearsUnset = isBlank(merged.years_of_experience) || Number(String(merged.years_of_experience).trim()) === 0
  // BL-017: urutan ini (Pengaturan Otomasi positif, lalu profiles.experience_years, lalu hitungan riwayat kerja) sama dengan
  // resolveDeclaredYears di experience-figure.ts, fungsi yang dipakai surat lamaran; tests/experience-figure.test.ts mengunci kesamaannya.
  if (yearsUnset) {
    if (Number.isFinite(yearsFromProfile) && yearsFromProfile > 0) {
      merged.years_of_experience = String(yearsFromProfile)
      fromProfile.add('years_of_experience')
    } else {
      const nonIntern = deriveExperienceYears(workExperiences, now, { excludeInternships: true, conservativeYearOnly: true })
      const d = nonIntern && nonIntern.used > 0 ? nonIntern : deriveExperienceYears(workExperiences, now, { conservativeYearOnly: true })
      if (d && d.years > 0) {
        merged.years_of_experience = String(d.years)
        fromProfile.add('years_of_experience')
        derived.add('years_of_experience')
      }
    }
  }
  if (!profileRow) return { settings: merged, fromProfile, derived }
  const fill = (key: string, value: unknown) => {
    const v = typeof value === 'number' ? String(value) : text(value)
    if (v && isBlank(merged[key])) {
      merged[key] = v
      fromProfile.add(key)
    }
  }
  const fullName = text(profileRow.full_name).replace(/\s+/g, ' ')
  if (fullName && isBlank(merged.first_name) && isBlank(merged.last_name)) {
    const [first, ...rest] = fullName.split(' ')
    merged.first_name = first
    fromProfile.add('first_name')
    if (rest.length) {
      merged.last_name = rest.join(' ')
      fromProfile.add('last_name')
    }
  }
  fill('phone_number', profileRow.phone)
  fill('linkedin_url', profileRow.linkedin_url)
  fill('website', profileRow.portfolio_url)
  fill('current_city', cityFromLocation(profileRow.location))
  fill('country', countryFromLocation(profileRow.location))
  return { settings: merged, fromProfile, derived }
}

/**
 * Jalankan pertanyaan standar lewat `filler` (default: FormAutofillService.fillField) dan bentuk jawaban
 * yang siap disimpan di approval_requests.answers. Aturannya:
 *   needs_review = needsReview dari filler, ATAU keyakinan tidak tinggi (<= 0,8), ATAU jawaban kosong,
 *                  ATAU jawaban dari AI, ATAU data sumbernya belum diisi pengguna.
 */
// The AI question can wait on a whole model chain (Numes, Gemini, OpenRouter free models, Groq, then Anthropic last). Creating the approval
// must not hang on it: after this long the answer is left as "no data, check it yourself".
const rawAnswerTimeout = Number(process.env.APPROVAL_ANSWER_TIMEOUT_MS)
const AI_ANSWER_TIMEOUT_MS = Number.isFinite(rawAnswerTimeout) && rawAnswerTimeout > 0 ? rawAnswerTimeout : 25_000

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`answer timed out after ${ms} ms`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

export async function buildApprovalAnswers(
  input: AnswerInput,
  filler: Filler = (f, c) => formAutofillService.fillField(f, c),
  timeoutMs: number = AI_ANSWER_TIMEOUT_MS
): Promise<ApprovalAnswer[]> {
  const { profile, job } = input
  const merged = mergeProfileIntoSettings(input.settings, input.profileRow, input.workExperiences, input.now)
  const run: AnswerRun = {
    ctx: {
      jobTitle: job.title,
      company: job.company,
      jobDescription: job.description,
      userSettings: merged.settings,
      userProfile: profile,
      jobLocation: job.location ?? null,
    },
    settings: merged.settings,
    fromProfile: merged.fromProfile,
    derived: merged.derived,
    email: profile.email,
    hasWorkHistory: Array.isArray(input.workExperiences) && input.workExperiences.length > 0,
    filler,
    timeoutMs,
  }

  const out: ApprovalAnswer[] = []
  // STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-cards.test.ts) | E2E BELUM
  // Kartu terikat negara (sponsor visa) hanya dibuat bila relevan untuk lowongan dan negara pelamar ini.
  const questions = standardQuestions(job.company, {
    job: { location: job.location, description: job.description },
    applicantCountry: merged.settings.country,
  })
  for (const q of questions) out.push(await answerOne(q, run))
  return flagExperienceMismatch(out)
}

/** Bahan satu putaran jawaban: dipakai pembuatan persetujuan (buildApprovalAnswers) dan penyegaran saat dibaca (refreshApprovalAnswers). */
interface AnswerRun {
  ctx: FormContext
  /** Pengaturan gabungan (Pengaturan Otomasi + Profil), hasil mergeProfileIntoSettings. */
  settings: Record<string, any>
  fromProfile: Set<string>
  derived: Set<string>
  email: string | null | undefined
  hasWorkHistory: boolean
  filler: Filler
  timeoutMs: number
}

// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Satu kartu dari satu pertanyaan standar. Satu-satunya jalur yang membentuk kartu: buildApprovalAnswers (saat persetujuan
 * dibuat) dan refreshApprovalAnswers (saat persetujuan pending dibaca) sama-sama memanggilnya, jadi aturan keyakinan,
 * sumber Profil, dan penanda cek tidak bisa berbeda antara kartu baru dan kartu yang disegarkan.
 */
async function answerOne(q: StandardQuestion, run: AnswerRun): Promise<ApprovalAnswer> {
  const { settings } = run
  const missing = q.requires
    ? isBlank(q.requires === 'email' ? run.email : settings[q.requires]) ||
      // Gaji 0 (UI lama menyimpan 0 untuk kolom kosong) belum diisi, bukan jawaban. Masa pemberitahuan 0 jawaban sah (langsung).
      isUnsetNumber(q.requires, settings[q.requires])
    : false
  if (missing) {
    // Tanpa data sumber, nilai bawaan aturan (mis. "0 tahun") hanya menyesatkan: kosongkan dan tandai.
    return { question: q.display, answer: '', confidence: 0, needs_review: true, source: 'default' }
  }
  let res: FillResult
  try {
    res = await withTimeout(run.filler(q.field, run.ctx), run.timeoutMs)
  } catch (e) {
    return { question: q.display, answer: '', confidence: 0, needs_review: true, source: 'default' }
  }
  const answer = asText(res.value)
  // Jawaban aturan yang datanya berasal dari Profil (bukan Pengaturan Otomasi) diberi sumber 'profile'.
  const viaProfile = res.source === 'rule' && !!q.requires && run.fromProfile.has(q.requires) && answer.trim() !== ''
  let confidence = viaProfile ? Math.min(res.confidence, PROFILE_CONFIDENCE[q.requires!] ?? 0.85) : res.confidence
  let source: AnswerSource = viaProfile ? 'profile' : res.source
  if (viaProfile && run.derived.has(q.requires!)) confidence = Math.min(confidence, DERIVED_YEARS_CONFIDENCE)
  // Jawaban 0 tahun padahal ada riwayat kerja (mis. nilai bawaan 0 di Pengaturan Otomasi, atau semua peran kurang
  // dari setahun): jangan dilaporkan yakin. Rendah dan wajib dicek pengguna.
  if (q.requires === 'years_of_experience' && run.hasWorkHistory && Number(answer.trim()) === 0 && answer.trim() !== '') {
    confidence = Math.min(confidence, CONTRADICTED_YEARS_CONFIDENCE)
    source = 'default'
  }
  // "No" persis pada sponsor visa adalah nilai bawaan kolom di database, bukan pilihan pengguna (pilihannya
  // tersimpan "no" atau "yes" huruf kecil). Jawabannya tetap ditampilkan, tetapi bukan jawaban yakin: sedang,
  // sumber "belum ada data", dan wajib dicek (uji klik produksi 20 November 2026, temuan 15).
  if (q.requires === 'require_visa' && isUnconfirmedVisaDefault(settings.require_visa) && answer.trim() !== '') {
    confidence = Math.min(confidence, UNCONFIRMED_DEFAULT_CONFIDENCE)
    source = 'default'
  }
  return {
    question: q.display,
    answer,
    confidence,
    source,
    needs_review:
      res.needsReview ||
      confidenceLevel(confidence) !== 'high' ||
      answer.trim() === '' ||
      (source !== 'rule' && source !== 'profile'),
  }
}

/** Angka lama pengalaman yang dipakai jawaban ini: jawaban "Total pengalaman kerja (tahun)" bila bukan nilai bawaan. */
export function experienceYearsFromAnswers(answers: ApprovalAnswer[]): number | null {
  const a = answers.find((x) => x.question === EXPERIENCE_QUESTION)
  if (!a || a.source === 'default') return null
  return parseDeclaredYears(a.answer)
}

/**
 * Satu angka pengalaman untuk semua teks (BL-017, persetujuan Dealls Artra 3 Desember 2026: surat menulis 16 bulan,
 * jawaban AI dan kolom aturan menulis 3 tahun). Jawaban lain yang menyebut lama pengalaman berbeda dari angka itu
 * ditandai `needs_review` dengan catatan. Bila `coverLetter` diberikan dan berbeda, penandanya dipasang pada kartu
 * "Total pengalaman kerja (tahun)". Tanpa angka sah (`figureYears` kosong dan jawaban tahun belum terisi) tidak ada yang diubah.
 */
export function flagExperienceMismatch(
  answers: ApprovalAnswer[],
  opts: { coverLetter?: string | null; figureYears?: number | null } = {}
): ApprovalAnswer[] {
  const years = opts.figureYears ?? experienceYearsFromAnswers(answers)
  if (years === null || years === undefined) return answers
  const letterClaims = opts.coverLetter ? findExperienceMismatches(opts.coverLetter, years) : []
  return answers.map((a) => {
    const notes: string[] = []
    if (a.question === EXPERIENCE_QUESTION) {
      if (letterClaims.length > 0) notes.push(experienceMismatchNote(letterClaims, years, 'Surat lamaran'))
    } else if (a.answer.trim()) {
      const claims = findExperienceMismatches(a.answer, years)
      if (claims.length > 0) notes.push(experienceMismatchNote(claims, years, `Jawaban "${a.question.slice(0, 60)}"`))
    }
    if (notes.length === 0) return a
    // STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
    // Aman dipanggil berulang: catatan yang sudah ada di kartu tidak ditulis dua kali (pembuatan persetujuan memanggil
    // fungsi ini dua kali, dan tulis ulang atau sunting surat memanggilnya lagi pada jawaban yang sudah tersimpan).
    const fresh = notes.filter((n) => !(a.note ?? '').includes(n))
    if (fresh.length === 0) return a.needs_review ? a : { ...a, needs_review: true }
    return { ...a, needs_review: true, note: [a.note, ...fresh].filter(Boolean).join(' ') }
  })
}

// STATUS BL-017: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/experience-figure-regenerate.test.ts) | E2E BELUM
// Bentuk catatan surat dari experienceMismatchNote(..., 'Surat lamaran'); tests/experience-figure-regenerate.test.ts menjaga kecocokannya.
const LETTER_NOTE_RE = /Surat lamaran menyebut lama pengalaman [\s\S]*?, sedangkan profilmu mencatat [\d.]+ tahun\. Periksa dan samakan angkanya sebelum menyetujui\. ?/g

/**
 * Lepas catatan surat lama dari kartu "Total pengalaman kerja (tahun)". Bila tidak ada catatan lain, penanda
 * `needs_review` dikembalikan ke nilai dasarnya (aturan yang sama dengan buildApprovalAnswers), bukan dibiarkan menyala.
 */
function clearLetterNote(a: ApprovalAnswer): ApprovalAnswer {
  return clearNote(a, 'Surat lamaran menyebut lama pengalaman', LETTER_NOTE_RE)
}

// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// Bentuk catatan jawaban dari experienceMismatchNote(..., `Jawaban "<pertanyaan>"`), dibuat flagExperienceMismatch pada kartu selain angka pengalaman.
const ANSWER_NOTE_RE = /Jawaban "[\s\S]*?" menyebut lama pengalaman [\s\S]*?, sedangkan profilmu mencatat [\d.]+ tahun\. Periksa dan samakan angkanya sebelum menyetujui\. ?/g

/** Lepas catatan jawaban lama dari kartu selain angka pengalaman (mis. kartu AI) supaya dihitung ulang terhadap angka pengalaman terbaru. */
function clearAnswerNote(a: ApprovalAnswer): ApprovalAnswer {
  return clearNote(a, 'Jawaban "', ANSWER_NOTE_RE)
}

function clearNote(a: ApprovalAnswer, marker: string, noteRe: RegExp): ApprovalAnswer {
  if (!a.note || !a.note.includes(marker)) return a
  const rest = a.note.replace(noteRe, '').replace(/\s+/g, ' ').trim()
  const { note: _old, ...base } = a
  if (rest) return { ...base, note: rest }
  // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
  // Jawaban yang sudah disunting pengguna (source 'user') tidak kembali "Perlu dicek" hanya karena catatannya dilepas.
  const baseline =
    confidenceLevel(a.confidence) !== 'high' ||
    a.answer.trim() === '' ||
    (a.source !== 'rule' && a.source !== 'profile' && a.source !== 'user')
  return { ...base, needs_review: baseline }
}

/**
 * Hitung ulang penanda surat pada jawaban yang sudah tersimpan, sesudah suratnya berubah (sunting tangan atau tulis ulang).
 * Catatan surat lama dilepas dulu, lalu surat baru diperiksa: catatan basi hilang, atau catatan baru muncul.
 * Tanpa angka sah (`figureYears` kosong) jawaban tidak diubah.
 */
export function reflagExperienceMismatch(
  answers: ApprovalAnswer[],
  coverLetter: string | null | undefined,
  figureYears: number | null | undefined
): ApprovalAnswer[] {
  const years = figureYears ?? experienceYearsFromAnswers(answers)
  if (years === null || years === undefined) return answers
  const cleared = answers.map((a) => (a.question === EXPERIENCE_QUESTION ? clearLetterNote(a) : a))
  return flagExperienceMismatch(cleared, { coverLetter, figureYears: years })
}

/**
 * Jawaban tersimpan sebuah persetujuan dengan penanda surat yang dihitung ulang dari `coverLetter`. Angka pengalaman
 * memakai urutan yang sama dengan POST /api/approvals: nilai di jawaban, lalu Pengaturan Otomasi/profil. Mengembalikan
 * null bila persetujuan tidak punya jawaban tersimpan (tidak ada yang perlu ditulis).
 */
export async function recomputeExperienceFlag(
  db: AnswersDb,
  userId: string,
  storedAnswers: unknown,
  coverLetter: string
): Promise<ApprovalAnswer[] | null> {
  if (!Array.isArray(storedAnswers) || storedAnswers.length === 0) return null
  const answers = storedAnswers as ApprovalAnswer[]
  const figureYears = experienceYearsFromAnswers(answers) ?? (await loadDeclaredYears(db, userId))
  return reflagExperienceMismatch(answers, coverLetter, figureYears)
}

/** Angka pengalaman yang dinyatakan pengguna (Pengaturan Otomasi, lalu profil). Galat baca = null (tidak ada pemeriksaan). */
export async function loadDeclaredYears(db: AnswersDb, userId: string): Promise<number | null> {
  try {
    const [{ data: settings }, { data: profileRow }] = await Promise.all([
      db.from('user_automation_settings').select('years_of_experience').eq('user_id', userId).maybeSingle(),
      db.from('profiles').select('experience_years').eq('id', userId).maybeSingle(),
    ])
    return declaredYearsFrom(settings, profileRow)
  } catch {
    return null
  }
}

/** Angka pengalaman yang dinyatakan pengguna dari baris yang sudah terbaca: Pengaturan Otomasi positif menang atas profil. */
function declaredYearsFrom(
  settings: Record<string, any> | null | undefined,
  profileRow: Record<string, any> | null | undefined
): number | null {
  return resolveDeclaredYears(settings?.years_of_experience, profileRow?.experience_years)?.years ?? null
}

function isBlank(v: unknown): boolean {
  return v == null || (typeof v === 'string' && v.trim() === '')
}

/** Minimal shape of the Supabase client used here. */
export interface AnswersDb {
  from(table: string): any
}

/**
 * Baca data pengguna dan lowongan, lalu bangun jawaban. Tidak pernah melempar: kegagalan apa pun
 * menghasilkan daftar kosong, supaya pengajuan persetujuan tidak tertahan oleh fitur pratinjau ini.
 */
/**
 * Penghargaan dan publikasi pengguna sebagai baris konteks (maks. 8). Membaca tabel `achievements`; kegagalan
 * membaca tidak boleh menggagalkan jawaban lain, jadi hasilnya kosong dan jawaban dibuat tanpa daftar ini.
 */
async function loadAchievementRows(db: AnswersDb, userId: string): Promise<any[]> {
  try {
    const { data } = await db
      .from('achievements')
      .select('title, category, issuer, achievement_date, description, is_featured, created_at')
      .eq('user_id', userId)
      .order('achievement_date', { ascending: false, nullsFirst: false })
      .limit(50)
    return Array.isArray(data) ? data : []
  } catch (e) {
    console.warn('[approval-answers] penghargaan tidak terbaca, jawaban dibuat tanpa daftar ini:', (e as Error)?.message)
    return []
  }
}

/** Pendidikan pengguna (IPK, status studi) untuk prompt dan penjaga klaim. Kegagalan membaca = kosong, jawaban tetap dibuat. */
async function loadEducationRows(db: AnswersDb, userId: string): Promise<any[]> {
  try {
    const { data } = await db
      .from('education')
      .select('institution, degree, field_of_study, start_year, end_year, is_current, gpa, max_gpa')
      .eq('user_id', userId)
      .limit(20)
    return Array.isArray(data) ? data : []
  } catch (e) {
    console.warn('[approval-answers] pendidikan tidak terbaca, jawaban dibuat tanpa data ini:', (e as Error)?.message)
    return []
  }
}

type WorkExpSchemaTier = 'full' | 'no_notes' | 'base'
const WORK_EXP_SCHEMA_CACHE_TTL_MS = 5 * 60 * 1000
// Cache per instance db agar panggilan berikutnya tidak terus menembak query 42703 sementara tiap FakeDb test tetap terisolasi.
const workExpTierByDb = new WeakMap<object, { tier: WorkExpSchemaTier; checkedAt: number }>()

// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
const WORK_EXP_SELECTS: Record<WorkExpSchemaTier, string> = {
  full: 'start_date, end_date, is_current, employment_type, role_title, notes, description',
  no_notes: 'start_date, end_date, is_current, employment_type, role_title',
  base: 'start_date, end_date, is_current',
}

function isMissingWorkExpColError(error: any, colPattern: RegExp): boolean {
  if (!error) return false
  return error.code === '42703' || error.code === 'PGRST204' || colPattern.test(String(error.message ?? ''))
}

/** Reset cache deteksi kolom `work_experiences` (untuk pengujian atau setelah migrasi). */
export function resetWorkExperienceSchemaCache(db?: object): void {
  if (db) workExpTierByDb.delete(db)
}

/**
 * Periode kerja pengguna untuk menghitung tahun pengalaman. Gagal membaca = null (jawaban dibuat tanpa hitungan ini,
 * seperti sebelum fitur ini ada), jadi pengajuan persetujuan tidak tertahan.
 * Hasil deteksi kolom di-cache per instance DB (TTL 5 menit) agar kolom yang belum dimigrasi tidak memicu 42703 berulang.
 */
async function loadWorkExperiences(db: AnswersDb, userId: string): Promise<Array<Record<string, any>> | null> {
  try {
    const cached = typeof db === 'object' && db !== null ? workExpTierByDb.get(db) : undefined
    const cacheFresh = cached !== undefined && Date.now() - cached.checkedAt < WORK_EXP_SCHEMA_CACHE_TTL_MS
    const freshTier: WorkExpSchemaTier = cacheFresh ? cached.tier : 'full'

    const setTier = (tier: WorkExpSchemaTier) => {
      if (typeof db === 'object' && db !== null) {
        workExpTierByDb.set(db, { tier, checkedAt: Date.now() })
      }
    }
    // Cache hanya dicatat saat tingkat kolom turun. Saat bacaan sukses pada tingkat yang sama, `checkedAt` tidak
    // disegarkan: kalau disegarkan, lalu lintas yang rutin membuat cache tidak pernah kedaluwarsa dan kolom `notes`
    // yang baru dimigrasi tidak pernah dicoba lagi sampai proses dimulai ulang.
    const rememberSuccess = (tier: WorkExpSchemaTier) => {
      if (tier === 'full') {
        if (typeof db === 'object' && db !== null) workExpTierByDb.delete(db)
      } else if (!(cacheFresh && cached.tier === tier)) {
        setTier(tier)
      }
    }

    const tiers: WorkExpSchemaTier[] =
      freshTier === 'full' ? ['full', 'no_notes', 'base'] : freshTier === 'no_notes' ? ['no_notes', 'base'] : ['base']

    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i]
      const { data, error } = await db.from('work_experiences').select(WORK_EXP_SELECTS[tier]).eq('user_id', userId).limit(100)
      if (!error) {
        rememberSuccess(tier)
        return Array.isArray(data) ? data : null
      }
      const pattern = tier === 'full' ? /notes|employment_type|role_title|does not exist|schema cache/i : /employment_type|role_title|does not exist|schema cache/i
      if (!isMissingWorkExpColError(error, pattern) || i === tiers.length - 1) {
        return null
      }
      setTier(tiers[i + 1])
    }
    return null
  } catch (e) {
    console.warn('[approval-answers] riwayat kerja tidak terbaca, tahun pengalaman tidak dihitung:', (e as Error)?.message)
    return null
  }
}

export async function prepareApprovalAnswers(
  db: AnswersDb,
  args: { userId: string; email?: string | null; jobId?: string | null; jobTitle: string; company: string },
  filler?: Filler
): Promise<ApprovalAnswer[]> {
  try {
    const [{ data: settings }, { data: profileRow }, { data: skills }, { data: jobRow }, achievementRows, educationRows, workExperiences] = await Promise.all([
      db.from('user_automation_settings').select('*').eq('user_id', args.userId).maybeSingle(),
      db.from('profiles').select('*').eq('id', args.userId).maybeSingle(),
      // STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/approval-answers-claim-guards.test.ts) | E2E BELUM
      // Kategori dan tingkat dibaca: jawaban "Mengapa tertarik" memakai tingkat bahasa (English 3 dari 5 bukan "fluent").
      db.from('user_skills').select('name, category, proficiency_level').eq('user_id', args.userId),
      args.jobId ? db.from('jobs').select('description, location').eq('id', args.jobId).maybeSingle() : Promise.resolve({ data: null }),
      loadAchievementRows(db, args.userId),
      loadEducationRows(db, args.userId),
      loadWorkExperiences(db, args.userId),
    ])
    // STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/approval-answers-claim-guards.test.ts) | E2E BELUM
    // Tahun penghargaan dikoreksi (tanggal isian 2025-01-01 untuk makalah ICIC-APTIKOM 2026) sebelum jadi baris prompt.
    const achievements = buildAchievementLines(withCanonicalAchievementYears(achievementRows))
    // STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
    const claimFacts = buildClaimFacts({ skills, education: educationRows, achievements: achievementRows, workExperiences })
    const educationLines = educationPromptLines(educationRows)
    return await buildApprovalAnswers(
      {
        settings: settings ?? {},
        profileRow: profileRow ?? null,
        workExperiences,
        profile: {
          email: args.email ?? null,
          skills: (skills ?? []).map((s: any) => s.name).filter(Boolean),
          ...(achievements.length > 0 ? { achievements } : {}),
          claimFacts,
          ...(educationLines.length > 0 ? { educationLines } : {}),
        },
        job: {
          title: args.jobTitle,
          company: args.company,
          description: String(jobRow?.description ?? ''),
          location: typeof jobRow?.location === 'string' ? jobRow.location : null,
        },
      },
      filler
    )
  } catch (e) {
    console.warn('[approval-answers] gagal menyiapkan jawaban:', (e as Error)?.message)
    return []
  }
}

// STATUS UAT-050: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
/**
 * Penyegaran kartu jawaban persetujuan pending (UAT-050, jalan buntu). Kartu disimpan sekali saat persetujuan dibuat,
 * jadi pengguna yang mengisi Profil sesudahnya melihat kartu "(kosong: isi dulu di Profil atau Pengaturan Agen)" tanpa
 * jalan keluar. Saat persetujuan pending dibaca, kartu berbasis pengaturan (pertanyaan dengan `requires`) dihitung ulang
 * dari pengaturan, profil, dan riwayat kerja pengguna SEKARANG lewat answerOne, jalur yang sama dengan pembuatan
 * persetujuan. Kartu tanpa `requires` (jawaban AI "Mengapa tertarik...") tidak disentuh dan model tidak dipanggil.
 */

/** Data pengguna yang dibaca sekali per permintaan untuk menyegarkan banyak persetujuan. */
export interface AnswerSources {
  settings: Record<string, any>
  profileRow: Record<string, any> | null
  workExperiences: Array<Record<string, any>>
}

/**
 * Baca pengaturan, profil, dan riwayat kerja pengguna. null bila ada yang gagal dibaca: kartu tersimpan dibiarkan,
 * karena kartu yang dihitung dari data separuh akan menimpa jawaban yang benar dengan kosong.
 */
export async function loadAnswerSources(db: AnswersDb, userId: string): Promise<AnswerSources | null> {
  try {
    const [settingsRes, profileRes, workExperiences] = await Promise.all([
      db.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle(),
      db.from('profiles').select('*').eq('id', userId).maybeSingle(),
      loadWorkExperiences(db, userId),
    ])
    if (settingsRes?.error || profileRes?.error || workExperiences === null) return null
    return { settings: settingsRes?.data ?? {}, profileRow: profileRes?.data ?? null, workExperiences }
  } catch (e) {
    console.warn('[approval-answers] data pengguna tidak terbaca, kartu tidak disegarkan:', (e as Error)?.message)
    return null
  }
}

/** Bandingkan isi kartu tanpa peduli urutan kunci: jsonb Postgres menyimpan kunci dalam urutan lain dari yang ditulis. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

export function sameAnswers(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

/**
 * Kartu tersimpan sebuah persetujuan pending dengan kartu berbasis pengaturan dihitung ulang dari `sources`. Urutan dan
 * kartu lain dipertahankan. Catatan angka pengalaman (BL-017) dihitung ulang dari surat `coverLetter` dan angka
 * pengalaman terkini lewat reflagExperienceMismatch, urutan angka yang sama dengan POST /api/approvals (nilai di kartu,
 * lalu Pengaturan Otomasi/profil). Mengembalikan null bila tidak ada kartu tersimpan.
 */
export async function refreshApprovalAnswers(
  stored: unknown,
  sources: AnswerSources,
  args: { email?: string | null; company: string; jobTitle?: string | null; coverLetter?: string | null; now?: Date },
  filler: Filler = (f, c) => formAutofillService.fillField(f, c)
): Promise<ApprovalAnswer[] | null> {
  if (!Array.isArray(stored) || stored.length === 0) return null
  const merged = mergeProfileIntoSettings(sources.settings, sources.profileRow, sources.workExperiences, args.now)
  const run: AnswerRun = {
    ctx: {
      jobTitle: args.jobTitle ?? '',
      company: args.company,
      jobDescription: '',
      // use_ai dimatikan: pertanyaan berbasis pengaturan dijawab aturan, dan membaca persetujuan tidak boleh memanggil model.
      userSettings: { ...merged.settings, use_ai: false },
      userProfile: { email: args.email ?? null, skills: [] },
    },
    settings: merged.settings,
    fromProfile: merged.fromProfile,
    derived: merged.derived,
    email: args.email ?? null,
    hasWorkHistory: sources.workExperiences.length > 0,
    filler,
    timeoutMs: AI_ANSWER_TIMEOUT_MS,
  }
  const settingsBased = new Map(standardQuestions(args.company).filter((q) => q.requires).map((q) => [q.display, q] as const))

  const next: ApprovalAnswer[] = []
  for (const card of stored as ApprovalAnswer[]) {
    const q = card && typeof card.question === 'string' ? settingsBased.get(card.question) : undefined
    // STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
    // Kartu yang sudah ditulis pengguna (source 'user') tidak dihitung ulang dari pengaturan: sunting pengguna tidak boleh tertimpa.
    next.push(q && card.source !== 'user' ? await answerOne(q, run) : card)
  }

  const figureYears = experienceYearsFromAnswers(next) ?? declaredYearsFrom(sources.settings, sources.profileRow)
  // Catatan jawaban lama pada kartu yang tidak dihitung ulang (kartu AI) dilepas dulu: angka pengalaman bisa berubah sejak
  // catatan itu ditulis. Tanpa angka sah tidak ada yang diperiksa, jadi catatannya dibiarkan.
  const cleared = figureYears === null ? next : next.map((c) => (settingsBased.has(c.question) ? c : clearAnswerNote(c)))
  return reflagExperienceMismatch(cleared, args.coverLetter, figureYears)
}

/**
 * Segarkan kartu persetujuan pending milik `userId` untuk dibaca layar Persetujuan (GET /api/approvals/pending dan
 * GET /api/approvals/:id). Data pengguna dibaca sekali untuk semua baris. Kartu yang berubah ikut ditulis ke
 * approval_requests.answers (hanya baris milik pengguna yang masih `pending`) supaya persetujuan, worker, dan ekstensi
 * membaca nilai yang sama dengan layar. Tidak pernah melempar: gagal membaca atau menulis mengembalikan kartu yang ada
 * (galat tulis dicatat, nilai segar tetap dikembalikan).
 */
export async function refreshPendingApprovals<T extends Record<string, any>>(
  db: AnswersDb,
  userId: string,
  email: string | null | undefined,
  rows: T[],
  warn: (message: string, err?: unknown) => void = (m, e) => console.warn(m, (e as Error)?.message ?? e)
): Promise<T[]> {
  const candidates = rows.filter((r) => r?.status === 'pending' && Array.isArray(r.answers) && r.answers.length > 0)
  if (candidates.length === 0) return rows
  const sources = await loadAnswerSources(db, userId)
  if (!sources) return rows

  const writes: Array<Promise<void>> = []
  const out = await Promise.all(
    rows.map(async (row) => {
      if (!candidates.includes(row)) return row
      let refreshed: ApprovalAnswer[] | null
      try {
        refreshed = await refreshApprovalAnswers(row.answers, sources, {
          email,
          company: String(row.company ?? ''),
          jobTitle: typeof row.job_title === 'string' ? row.job_title : null,
          coverLetter: typeof row.cover_letter === 'string' ? row.cover_letter : null,
        })
      } catch (e) {
        warn('[approval-answers] kartu gagal disegarkan, kartu tersimpan dipakai:', e)
        return row
      }
      if (!refreshed || sameAnswers(refreshed, row.answers)) return row
      writes.push(
        (async () => {
          try {
            const { error } = await db
              .from('approval_requests')
              .update({ answers: refreshed })
              .eq('id', row.id)
              .eq('user_id', userId)
              .eq('status', 'pending')
            if (error) warn('[approval-answers] kartu segar belum tersimpan, nilai segar tetap dikirim ke layar:', error)
          } catch (e) {
            warn('[approval-answers] kartu segar belum tersimpan, nilai segar tetap dikirim ke layar:', e)
          }
        })()
      )
      return { ...row, answers: refreshed }
    })
  )
  await Promise.all(writes)
  return out
}

/** Terima `answers` kiriman klien hanya bila bentuknya benar; buang sisanya. */
export function sanitizeClientAnswers(raw: unknown): ApprovalAnswer[] {
  if (!Array.isArray(raw)) return []
  const out: ApprovalAnswer[] = []
  for (const a of raw) {
    if (!a || typeof a !== 'object' || typeof (a as any).question !== 'string') continue
    const c = Number((a as any).confidence)
    out.push({
      question: String((a as any).question).slice(0, 300),
      answer: String((a as any).answer ?? '').slice(0, 2000),
      confidence: Number.isFinite(c) ? Math.min(1, Math.max(0, c)) : 0,
      needs_review: (a as any).needs_review !== false,
      source: ['rule', 'ai', 'default', 'profile'].includes((a as any).source) ? (a as any).source : 'default',
    })
  }
  return out
}

/** Ambil cover_letter dari ai_applications milik pengguna; null bila tidak ada, bukan milik pengguna, atau kosong. */
export async function coverLetterFromApplication(db: { from(t: string): any }, userId: string, applicationId: string): Promise<string | null> {
  try {
    const { data } = await db.from('ai_applications').select('cover_letter').eq('id', applicationId).eq('user_id', userId).maybeSingle()
    const text = typeof data?.cover_letter === 'string' ? data.cover_letter.trim() : ''
    return text || null
  } catch {
    return null
  }
}
