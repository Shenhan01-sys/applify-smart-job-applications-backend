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

export type SavedAnswerFit = { ok: true } | { ok: false; reason: SavedAnswerRejection; detail: string; leaveEmpty: boolean }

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
  ].join('|')
)

/** Teks yang menandai pertanyaan motivasi atau minat pada satu lowongan. Dipakai juga untuk label jawaban tersimpan. */
export function isJobSpecificMotivation(text: unknown): boolean {
  return MOTIVATION_RE.test(normalize(text))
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
 * Nilai yang lolos dipakai persis seperti sebelumnya.
 */
export function savedAnswerFits(control: FitControl, answer: string): SavedAnswerFit {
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
  }

  if (kind === 'text' && isProfileLinkControl(control)) {
    const ok = looksLikeWebUrl(value) || (isTwitterControl(control) && isBareHandle(value))
    if (!ok) return reject('not_a_url', 'kolom tautan profil, nilainya bukan URL', !required)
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
