import { isUrlValue, isUrlishControl } from './extension-field-guards.js'

/**
 * Kecocokan jawaban tersimpan (`user_form_answers`) dengan kontrol yang akan diisi.
 *
 * Uji kirim nyata SmartRecruiters 3 Desember 2026 (Grab, Intern [GIP] - Tech Engineering): jawaban tersimpan dipakai apa
 * adanya selama labelnya cocok, tanpa melihat apakah nilainya muat di kontrol itu. Tiga akibatnya:
 *   - UAT-029: kolom Facebook (opsional) terisi "N/A", portal menolak ("Please enter a valid Facebook profile URL.").
 *   - UAT-030: kolom "Let the company know about your interest working there" terisi surat minat untuk lowongan Grab yang lain
 *     (jawaban tersimpan tidak punya id lowongan).
 *   - UAT-031: kolom wajib City terisi headline profil (jawaban tersimpan berlabel "city" salah isi), portal menolak ("City is required").
 *
 * Fungsi di sini murni dan tidak menyentuh basis data: perencana memanggil `savedAnswerFits` sebelum menerima jawaban tersimpan,
 * baik di langkah 1 (label cocok) maupun saat model memilih token `{{saved_answer_N}}`.
 */

/** Bagian kontrol yang dibaca. `SanitizedExtControl` memenuhinya. Semuanya opsional kecuali `kind` dan `label`. */
export interface FitControl {
  kind: string
  label: string
  groupLabel?: string
  name?: string
  elementId?: string
  placeholder?: string
  inputType?: string
  inputMode?: string
  required?: boolean
  options?: readonly string[]
  maxLength?: number
  searchable?: boolean
  role?: string
  sectionHeading?: string
  groupHeading?: string
  helperText?: string
  errorText?: string
}

export type SavedAnswerRejection =
  /** "N/A", "-", "none", kosong: bukan jawaban, tidak pernah diketik. */
  | 'null_like'
  /** Kolom tautan profil (Facebook, LinkedIn, X, website) tetapi nilainya bukan URL. */
  | 'not_a_url'
  /** Kolom kota atau lokasi tetapi nilainya kalimat atau terlalu panjang. */
  | 'not_a_place'
  /** Kolom pendek (nama, telepon, email, kode pos, atau maxLength <= 100) tetapi nilainya lebih dari satu kalimat. */
  | 'too_long_for_short_field'
  /** Teks motivasi atau minat yang khusus untuk satu lowongan: jawaban tersimpan tidak punya id lowongan. */
  | 'job_specific'
  /** Kolom tautan satu situs (Facebook) tetapi nilainya alamat situs lain (LinkedIn): portal menolaknya. */
  | 'wrong_site'
  /** Alamat yang diketik model tidak berasal dari profil atau jawaban tersimpan pengguna: karangan, tidak boleh dipakai. */
  | 'unverified_link'

export type SavedAnswerFit = { ok: true } | { ok: false; reason: SavedAnswerRejection; detail: string; leaveEmpty: boolean }

/**
 * Konteks lowongan untuk aturan yang sadar lowongan (UAT-030). Semuanya opsional: tanpa `job.company` aturan isi tidak berjalan.
 * `savedLabel` adalah label pertanyaan tempat jawaban tersimpan itu dulu ditulis. `ownOrgs` adalah nama organisasi milik
 * pengguna sendiri (tempat kerja, kampus, penerbit prestasi) yang tidak dihitung sebagai perusahaan tujuan.
 */
export interface FitContext {
  job?: { title?: string | null; company?: string | null } | null
  savedLabel?: string
  ownOrgs?: readonly string[]
}

const reject = (reason: SavedAnswerRejection, detail: string, leaveEmpty = false): SavedAnswerFit => ({ ok: false, reason, detail, leaveEmpty })

const normalize = (text: unknown): string =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9@]+/g, ' ')
    .trim()

const wordCount = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length

/** Nilai yang bukan jawaban. Tanda baca dan huruf besar diabaikan: "N/A.", "n.a", "None", "—", "Tidak ada". */
const NULL_LIKE_RE = /^(?:n[ ./]{0,3}a|nil|nihil|null|undefined|none|not applicable|not available|empty|blank|tidak ada|tdk ada|tidak berlaku|belum ada|kosong)$/

export function isNullLikeAnswer(answer: unknown): boolean {
  const raw = String(answer ?? '').trim()
  // Kosong, atau hanya tanda baca dan garis: "-", "--", "—", "...", "/".
  if (!raw || !/[\p{L}\p{N}]/u.test(raw)) return true
  const n = raw
    .toLowerCase()
    .replace(/^[\s"'`([{]+|[\s"'`)\]}.!]+$/g, '')
    .replace(/\s+/g, ' ')
  return NULL_LIKE_RE.test(n)
}

/** Jumlah kalimat. Titik sesudah singkatan pendek ("St. Louis", "Dr. Budi", "Jl. Kaliurang") dan alamat ("e.g.") bukan akhir kalimat. */
export function sentenceCount(text: string): number {
  const t = String(text ?? '').trim()
  if (!t) return 0
  let count = 1
  const boundary = /([^\s.!?]+)[.!?]+(\s+)(?=[\p{L}\p{N}"'(])/gu
  for (const m of t.matchAll(boundary)) {
    const token = m[1]
    if (token.length < 3 || token.includes('.')) continue
    count++
  }
  count += (t.match(/\s*\n\s*(?=\S)/g) ?? []).length
  return count
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 2: tautan profil

const SOCIAL_RE = /\b(?:facebook|instagram|tiktok|youtube|twitter|fka twitter|telegram|discord|medium|behance|dribbble|kaggle|stack ?overflow|gitlab|bitbucket)\b/
const TWITTER_RE = /\btwitter\b|^x$|^x (?:profile|handle|account|url|link|username)\b/
const QUESTION_START_RE = /^(?:do|did|does|have|has|are|is|will|would|can|could|should|which|what|when|where|how|why|apakah|pernah|pernahkah|dimana|di mana|kapan|mengapa)\b/
const GENERIC_LABEL_RE = /^(?:profile|profil|account|akun|username|user name|handle|other|lainnya|custom|additional|extra|input|field|text)$/

function ownLabel(c: FitControl): string {
  return normalize(c.label || c.placeholder || c.name || c.elementId || '')
}

/** Kolom teks satu baris yang meminta tautan atau alamat profil. Pertanyaan ("Do you have a LinkedIn profile?") bukan kolom tautan. */
export function isProfileLinkControl(c: FitControl): boolean {
  if (c.kind !== 'text') return false
  if (String(c.inputType ?? '').toLowerCase() === 'url') return true
  const own = ownLabel(c)
  const rawLabel = String(c.label || c.placeholder || '')
  if (rawLabel.includes('?') || QUESTION_START_RE.test(own) || wordCount(own) > 8) return false
  if (SOCIAL_RE.test(own) || TWITTER_RE.test(own) || /^x (?:fka )/.test(own)) return true
  if (
    isUrlishControl({
      kind: 'text',
      label: c.label ?? '',
      groupLabel: c.groupLabel ?? '',
      name: c.name ?? '',
      placeholder: c.placeholder ?? '',
      inputType: c.inputType ?? '',
      elementId: c.elementId,
      inputMode: c.inputMode,
    } as Parameters<typeof isUrlishControl>[0])
  ) {
    return true
  }
  // Label polos atau kosong: kata kunci di teks bantuan ("Paste your profile link") menentukan.
  if (!own || GENERIC_LABEL_RE.test(own)) return /\b(?:urls?|links?|tautan|profile)\b/.test(normalize(c.helperText ?? ''))
  return false
}

const isTwitterControl = (c: FitControl): boolean => TWITTER_RE.test(ownLabel(c)) || /^x fka/.test(ownLabel(c)) || /\btwitter\b/.test(normalize(c.name ?? ''))

/** Satu alamat web: berskema http(s), atau tanpa skema tetapi berbentuk domain ("hans-porto-web.vercel.app", "www.x.com/budi"). */
export function looksLikeWebUrl(value: string): boolean {
  const v = value.trim()
  if (!v || /\s/.test(v)) return false
  if (/^https?:\/\//i.test(v)) {
    try {
      const u = new URL(v)
      return (u.protocol === 'http:' || u.protocol === 'https:') && /\.[a-z]{2,}$/i.test(u.hostname)
    } catch {
      return false
    }
  }
  return isUrlValue(v) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(v)
}

/** Nama pengguna X atau Twitter tanpa tautan: "HGunawan07" atau "@HGunawan07" (1 sampai 15 huruf, angka, garis bawah). */
const isBareHandle = (value: string): boolean => /^@?[A-Za-z0-9_]{1,15}$/.test(value.trim())

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
// Situs profil yang dikenal: label kolom menyebut situsnya dan alamat yang diketik harus milik situs itu. SmartRecruiters menolak
// "Please enter a valid Facebook profile URL." untuk alamat LinkedIn di kolom Facebook.
const PROFILE_SITES: ReadonlyArray<{ label: RegExp; host: RegExp }> = [
  { label: /\bfacebook\b/, host: /(?:^|\.)(?:facebook\.com|fb\.com|fb\.me)$/ },
  { label: /\binstagram\b/, host: /(?:^|\.)instagram\.com$/ },
  { label: /\btiktok\b/, host: /(?:^|\.)tiktok\.com$/ },
  { label: /\byoutube\b/, host: /(?:^|\.)(?:youtube\.com|youtu\.be)$/ },
  { label: /\btwitter\b|^x$|^x (?:profile|handle|account|url|link|username)\b|^x fka\b/, host: /(?:^|\.)(?:x\.com|twitter\.com)$/ },
  { label: /\blinkedin\b/, host: /(?:^|\.)(?:linkedin\.com|lnkd\.in)$/ },
  { label: /\bgithub\b/, host: /(?:^|\.)github\.com$/ },
  { label: /\bgitlab\b/, host: /(?:^|\.)gitlab\.com$/ },
  { label: /\bmedium\b/, host: /(?:^|\.)medium\.com$/ },
  { label: /\bbehance\b/, host: /(?:^|\.)behance\.net$/ },
  { label: /\bdribbble\b/, host: /(?:^|\.)dribbble\.com$/ },
  { label: /\bkaggle\b/, host: /(?:^|\.)kaggle\.com$/ },
]

function hostOf(value: string): string | null {
  const v = value.trim()
  if (!v || /\s/.test(v)) return null
  try {
    return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** true bila label kolom menyebut satu atau lebih situs profil dan alamat `value` milik situs lain yang dikenal. Label tanpa situs ("Website") tidak pernah bentrok. */
export function isWrongProfileSite(c: FitControl, value: string): boolean {
  const own = ownLabel(c)
  const named = PROFILE_SITES.filter((s) => s.label.test(own))
  if (named.length === 0) return false
  const host = hostOf(value)
  if (!host) return false
  const actual = PROFILE_SITES.find((s) => s.host.test(host))
  return actual !== undefined && !named.includes(actual)
}

/** Jejaring sosial pribadi (bukan LinkedIn, GitHub, atau situs portofolio): tidak ada token profil untuknya, jadi tanpa jawaban tersimpan kolomnya kosong. */
const PERSONAL_SOCIAL_RE = /\b(?:facebook|instagram|tiktok|youtube|snapchat|pinterest|threads|telegram|discord|whatsapp)\b/

export function isSocialNetworkControl(c: FitControl): boolean {
  if (c.kind !== 'text' || !isProfileLinkControl(c)) return false
  const own = ownLabel(c)
  return PERSONAL_SOCIAL_RE.test(own) || TWITTER_RE.test(own) || /^x fka\b/.test(own)
}

/** Bentuk baku sebuah alamat untuk dibandingkan: tanpa skema, www, "@", garis miring akhir, huruf kecil. */
export function canonicalLink(value: string): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/^@/, '')
    .replace(/[/?#]+$/, '')
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 3 dan 4: kota dan kolom pendek

const LOCATION_RE = /\b(?:city|kota|kabupaten|location|lokasi|domisili|town)\b/
const SHORT_IDENTITY_RE =
  /(?:\b(?:first|last|full|given|family|sur|nick|middle|preferred) ?name\b|^(?:your |applicant )?name$|^nama(?: lengkap| depan| belakang| panggilan)?$|\b(?:phone|telephone|telepon|mobile|whatsapp|handphone|no hp|email|e mail)\b|\b(?:zip|postal|postcode|kode pos)\b|\b(?:city|kota)\b)/

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 5: motivasi khusus lowongan

const MOTIVATION_RE = new RegExp(
  [
    String.raw`\bwhy\b.{0,60}\b(?:interested|interest|apply|applying|join|joining|want|work|working|choose|chose|excited|us|this (?:role|position|job|company|team|opportunity))\b`,
    String.raw`\binterest(?:ed)? (?:in|at) (?:this|the|our|us|working|joining|applying|being|becoming)\b`,
    String.raw`\binterest(?:ed)? (?:in )?(?:working|joining|to work)\b`,
    String.raw`\bmotivation\b`,
    String.raw`\bmotivasi\b`,
    String.raw`\bmessage to (?:the )?hiring\b`,
    String.raw`\bcover letter\b`,
    String.raw`\bsurat lamaran\b`,
    String.raw`\btell us why\b`,
    String.raw`\blet (?:the|us|our) (?:company|team|hiring)\b.{0,30}\bknow\b`,
    String.raw`\bmengapa\b.{0,40}\b(?:tertarik|melamar|ingin bergabung|memilih)\b`,
    String.raw`\balasan (?:melamar|tertarik|bergabung|memilih)\b`,
    String.raw`\bwhat (?:excites|attracts|draws|interests) you\b`,
    // STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
    // Label asli dari jawaban tersimpan produksi: "Tell us what motivates you to apply for Decathlon Indonesia?" dan
    // "What's most exciting to you about Palantir's mission". Tanpa pola ini jawaban untuk perusahaan lain ikut terpakai.
    String.raw`\bwhat (?:motivates?|motivated|drew|attracted|inspires?|inspired) you\b`,
    String.raw`\bmost (?:exciting|interesting|appealing)\b.{0,30}\babout\b`,
    String.raw`\bmemotivasi (?:anda|kamu)\b`,
    String.raw`\bapa yang (?:membuat|mendorong) (?:anda|kamu) (?:tertarik|melamar|ingin)\b`,
    String.raw`\bgood (?:fit|match) for (?:this|the|our)\b`,
  ].join('|')
)

/** Teks yang menandai pertanyaan motivasi atau minat pada satu lowongan. Dipakai juga untuk label jawaban tersimpan. */
export function isJobSpecificMotivation(text: unknown): boolean {
  return MOTIVATION_RE.test(normalize(text))
}

// ---------------------------------------------------------------------------------------------------------------------
// Aturan 6: isi jawaban menyebut perusahaan atau peran lain (UAT-030)

// STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
// Jawaban tersimpan tidak punya id lowongan (tabel `user_form_answers` hanya menyimpan kunci, label, dan isi). Label pertanyaan
// tidak selalu menandai teks khusus lowongan ("Cover note", "Anything else you want to share?"), jadi isinya diperiksa: bila memuat
// nama perusahaan atau peran yang BUKAN lowongan ini ("Dear Grab hiring team", "Decathlon's mission", "apply for Decathlon
// Indonesia"), jawaban itu ditulis untuk lowongan lain dan tidak dipakai ulang. Hanya pola yang jelas menunjuk majikan atau peran
// yang dipakai (sapaan, milik-perusahaan, "join", "apply to", "work at"); nama teknologi atau proyek pengguna tidak ikut.
const NAME_WORD = String.raw`[A-Z][\p{L}\p{N}&.'’-]*`
const NAME_AFTER_CUE = new RegExp(String.raw`^(?:the\s+)?(${NAME_WORD}(?:\s+${NAME_WORD}){0,3})`, 'u')
/** Pola pembuka (huruf besar atau kecil) yang diikuti nama perusahaan atau peran. */
const EMPLOYER_CUES: readonly RegExp[] = [
  /\b(?:dear|hi|hello)\s+/gi,
  /\bjoin(?:ing)?\s+/gi,
  /\bapply(?:ing)?\s+(?:to|for|at|with)\s+/gi,
  /\bapplications?\s+(?:to|for|at)\s+/gi,
  /\bwork(?:ing)?\s+(?:at|for)\s+/gi,
  /\b(?:career|careers|role|position|internship|opportunity|job|vacancy)\s+(?:at|with)\s+/gi,
  /\b(?:melamar|bergabung|bekerja|tertarik)\s+(?:di|pada|dengan|ke)\s+/gi,
]
const POSSESSIVE_NAME = new RegExp(
  String.raw`(${NAME_WORD}(?:\s+${NAME_WORD}){0,2})['’]s\s+(?:mission|vision|values|culture|team|teams|products?|platform|commitment|journey|impact|story)\b`,
  'gu'
)
/** Kata yang bukan nama perusahaan: sapaan umum, nama peran generik, dan kata hukum. */
const NOT_A_NAME = new Set([
  'hiring', 'recruiting', 'recruitment', 'recruiter', 'talent', 'hr', 'human', 'resources', 'manager', 'team', 'committee', 'company',
  'organization', 'organisation', 'sir', 'madam', 'there', 'all', 'everyone', 'i', 'we', 'my', 'this', 'your', 'our', 'the', 'a', 'an',
  'pt', 'cv', 'tbk', 'inc', 'llc', 'ltd', 'corp', 'co', 'group', 'indonesia', 'id', 'and', 'of', 'in', 'at', 'for', 'to',
])

const nameTokens = (text: unknown): string[] =>
  normalize(text)
    .split(' ')
    .filter((t) => t.length > 1 && !NOT_A_NAME.has(t))

/** Nama perusahaan atau peran yang disebut `text` lewat pola yang jelas (huruf besar kecil dibedakan hanya untuk namanya). */
export function employerMentions(text: unknown): string[] {
  const raw = String(text ?? '')
  const found: string[] = []
  for (const cue of EMPLOYER_CUES) {
    cue.lastIndex = 0
    for (const m of raw.matchAll(cue)) {
      const rest = raw.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 120)
      const name = NAME_AFTER_CUE.exec(rest)?.[1]
      if (name) found.push(name.replace(/[.'’&-]+$/, ''))
    }
  }
  POSSESSIVE_NAME.lastIndex = 0
  for (const m of raw.matchAll(POSSESSIVE_NAME)) found.push(m[1].replace(/[.'’&-]+$/, ''))
  return found.filter((n) => nameTokens(n).length > 0)
}

/** Nama perusahaan atau peran lain (bukan lowongan ini dan bukan organisasi milik pengguna) yang disebut `texts`, atau null. */
function otherJobMention(texts: readonly string[], ctx: FitContext): string | null {
  const company = String(ctx.job?.company ?? '').trim()
  if (!company) return null
  const mine = new Set([...nameTokens(company), ...nameTokens(ctx.job?.title ?? ''), ...(ctx.ownOrgs ?? []).flatMap((o) => nameTokens(o))])
  for (const text of texts) {
    for (const mention of employerMentions(text)) {
      const tokens = nameTokens(mention)
      if (tokens.length > 0 && !tokens.some((t) => mine.has(t))) return mention
    }
  }
  return null
}

// ---------------------------------------------------------------------------------------------------------------------

/**
 * Apakah jawaban tersimpan `answer` boleh mengisi `control`.
 *   1. Nilai kosong ("N/A", "-", "none", "tidak ada"): tidak pernah diketik ke kolom teks. Kolom opsional dibiarkan kosong
 *      (`leaveEmpty`), kolom wajib jatuh ke langkah berikutnya. Dropdown dan radio yang pilihannya persis "N/A" tetap boleh.
 *   2. Kolom tautan profil: hanya URL web, atau nama pengguna untuk X dan Twitter.
 *   3. Kolom kota atau lokasi: bukan kalimat, paling banyak 6 kata dan 60 huruf.
 *   4. Kolom pendek (nama, telepon, email, kode pos, kota, atau `maxLength` <= 100): satu kalimat, paling banyak 100 huruf.
 *   5. Teks motivasi atau minat pada lowongan ini: tidak pernah dari jawaban tersimpan; model menulisnya untuk lowongan ini.
 *   6. Teks bebas yang (label tersimpan atau isinya) menyebut perusahaan atau peran lain, bila konteks lowongan diberikan (UAT-030).
 *   7. Kolom tautan satu situs yang diisi alamat situs lain (UAT-029): LinkedIn di kolom Facebook.
 * Nilai yang lolos dipakai persis seperti sebelumnya.
 */
export function savedAnswerFits(control: FitControl, answer: string, ctx: FitContext = {}): SavedAnswerFit {
  const value = String(answer ?? '').trim()
  const kind = control.kind
  const hasOptions = (control.options?.length ?? 0) > 0
  const freeText = kind === 'text' || kind === 'textarea' || (kind === 'select' && !hasOptions)
  const required = control.required === true

  if (freeText && isNullLikeAnswer(value)) return reject('null_like', `"${value.slice(0, 20)}" bukan jawaban`, !required)

  if (kind === 'text' || kind === 'textarea') {
    const motivationText = [control.label, control.placeholder].join(' ')
    const inMotivationSection = kind === 'textarea' && isJobSpecificMotivation([control.sectionHeading, control.groupHeading].filter(Boolean).join(' '))
    if (isJobSpecificMotivation(motivationText) || inMotivationSection) {
      return reject('job_specific', 'teks motivasi untuk satu lowongan: jawaban tersimpan tidak punya id lowongan')
    }
    // STATUS UAT-030: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-job-aware-uat030.test.ts) | E2E BELUM
    // Teks bebas yang ditulis untuk perusahaan atau peran lain ("Dear Grab hiring team", "Decathlon's mission"): bukan untuk lowongan ini.
    if (!isProfileLinkControl(control)) {
      const other = otherJobMention([ctx.savedLabel ?? '', value], ctx)
      if (other) return reject('job_specific', `jawaban tersimpan menyebut perusahaan atau peran lain: ${other.slice(0, 40)}`)
    }
  }

  if (kind === 'text' && isProfileLinkControl(control)) {
    const ok = looksLikeWebUrl(value) || (isTwitterControl(control) && isBareHandle(value))
    if (!ok) return reject('not_a_url', 'kolom tautan profil, nilainya bukan URL', !required)
    // STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
    if (isWrongProfileSite(control, value)) return reject('wrong_site', 'kolom tautan satu situs, nilainya alamat situs lain', !required)
  }

  const own = ownLabel(control)
  if (freeText && kind !== 'textarea' && LOCATION_RE.test(own) && wordCount(own) <= 6 && !QUESTION_START_RE.test(own)) {
    const words = wordCount(value)
    if (words > 6 || value.length > 60 || sentenceCount(value) > 1 || /\n/.test(value)) {
      return reject('not_a_place', `kolom kota atau lokasi, nilainya ${words} kata dan ${value.length} huruf`)
    }
  }

  const shortIdentity =
    (kind === 'text' || (kind === 'select' && !hasOptions)) &&
    (SHORT_IDENTITY_RE.test(own) || control.inputType === 'tel' || control.inputType === 'email') &&
    wordCount(own) <= 6 &&
    !QUESTION_START_RE.test(own)
  const shortField = (kind === 'text' || kind === 'textarea') && control.maxLength !== undefined && control.maxLength <= 100
  if ((shortIdentity || shortField) && (value.length > 100 || sentenceCount(value) > 1)) {
    return reject('too_long_for_short_field', `kolom pendek, nilainya ${value.length} huruf dan ${sentenceCount(value)} kalimat`)
  }

  return { ok: true }
}

// STATUS UAT-029: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/saved-answer-fit-social-uat029.test.ts) | E2E BELUM
/**
 * Jawaban buatan model untuk kolom tautan profil. Model tidak punya alamat Facebook, Instagram, atau situs pengguna: yang ia
 * ketik di sini hanya salah satu dari "N/A" (ditolak portal), alamat karangan (klaim tanpa dasar), atau alamat profil lain yang
 * salah tempat. Satu-satunya yang sah: alamat yang persis ada di profil atau jawaban tersimpan pengguna (`knownLinks`), di
 * kolom situs yang sama. Kolom opsional yang ditolak dibiarkan kosong (`leaveEmpty`); kolom wajib menjadi pertanyaan.
 */
export function profileLinkAnswerFits(control: FitControl, answer: string, knownLinks: Iterable<string>): SavedAnswerFit {
  const value = String(answer ?? '').trim()
  const required = control.required === true
  if (control.kind !== 'text' || !isProfileLinkControl(control)) return { ok: true }
  if (isNullLikeAnswer(value)) return reject('null_like', `"${value.slice(0, 20)}" bukan jawaban`, !required)
  const urlOk = looksLikeWebUrl(value) || (isTwitterControl(control) && isBareHandle(value))
  if (!urlOk) return reject('not_a_url', 'kolom tautan profil, nilainya bukan URL', !required)
  if (isWrongProfileSite(control, value)) return reject('wrong_site', 'kolom tautan satu situs, nilainya alamat situs lain', !required)
  const wanted = canonicalLink(value)
  for (const known of knownLinks) if (canonicalLink(known) === wanted) return { ok: true }
  return reject('unverified_link', 'alamat tidak ada di profil atau jawaban tersimpan', !required)
}
