// STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS UAT-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/claim-guards.test.ts) | E2E BELUM
// Penjaga klaim deterministik untuk teks buatan model (surat lamaran, strategi, jawaban formulir teks bebas).
//
// REQ-071 G1, kejujuran isi AI. Prompt melarang karangan, tetapi model tetap menulis klaim yang tidak didukung data
// pengguna. Empat kasus nyata dari UAT 3 sampai 4 Desember 2026 ditangkap di kode, tanpa panggilan model:
//   1. Kemahiran bahasa (UAT-060): "I am fluent in English and Indonesian" untuk English tingkat 3 dari 5. Skala:
//      5 = penutur asli atau fasih, 4 = fasih atau profesional, 3 = kerja atau menengah, 1 sampai 2 = dasar.
//   2. Tahun penghargaan atau publikasi (BL-025): surat menulis "ICIC-APTIKOM, 2025" padahal makalahnya ICIC-APTIKOM 2026.
//      Penyebabnya `achievement_date` 2025-01-01 (tanggal isian), sementara tahun yang benar tertulis di deskripsi.
//   3. IPK (UAT-025): strategi menulis IPK 3.25 (syarat lowongan) seolah klaim kandidat, dan menyatakan IPK serta status
//      mahasiswa "tidak ada di profil" padahal tabel `education` memuatnya.
//   4. Pernyataan "tidak ada di profil" untuk fakta yang justru ada (pendidikan, IPK, bahasa).
//
// Berkas ini murni: tanpa impor, tanpa API Deno, Node, atau browser. Salinannya yang identik ada di
// applify-smart-job-applications/supabase/functions/_shared/claim-guards.ts (Edge Function generate-application, Deno);
// tests/claim-guards.test.ts memeriksa keduanya sama. Ubah di sini lalu salin.

export interface LanguageFact {
  /** Nama seperti di profil ("English"). */
  name: string
  /** Kunci baku ("english"). */
  key: string
  /** 1 sampai 5. Baris tanpa tingkat dianggap 3 (menengah). */
  level: number
}

export interface GpaFact {
  value: number
  scale: number
}

export interface AchievementYearFact {
  title: string
  /** Tahun yang dipakai surat: tahun di judul, tahun di deskripsi di samping nama penyelenggara, lalu tahun tanggal. */
  year: string
  /** Frasa (huruf kecil, tanpa tanda baca) yang menandai penghargaan ini di teks. */
  keys: string[]
}

/**
 * Data yang boleh dijadikan dasar klaim. `null` atau tidak diisi = data itu tidak tersedia bagi pemanggil, jadi
 * pemeriksaannya dilewati. Larik kosong = datanya ada tetapi kosong (klaim apa pun tentangnya tidak berdasar).
 */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export interface ClaimFacts {
  experience?: { totalYears: number; relevantYears: number } | null
  currentDegrees?: string[] | null
  languages?: LanguageFact[] | null
  gpa?: GpaFact[] | null
  achievements?: AchievementYearFact[] | null
  /** Ada baris pendidikan di profil (dasar pemeriksaan pernyataan "tidak ada di profil"). */
  hasEducation?: boolean
}

export type ClaimGuardKind = 'language_level' | 'gpa' | 'achievement_year' | 'missing_fact'

export interface ClaimGuardViolation {
  kind: ClaimGuardKind
  /** Kalimat lengkap seperti di teks. */
  sentence: string
  /** Bagian yang diklaim: "fluent in English", "3.25", "ICIC-APTIKOM 2025". */
  claim: string
  /** Kode alasan pendek, mis. `language:english:fluent`, `gpa:3.25`, `achievement_year:icic aptikom:2025`. */
  code: string
  /** Penjelasan singkat (Bahasa Indonesia) untuk catatan ke pengguna. */
  message: string
}

const norm = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/

// ───────────────────────────────────────────────────────────── 1. kemahiran bahasa

const LANGUAGE_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['english', ['english', 'inggris', 'bahasa inggris']],
  ['indonesian', ['indonesian', 'bahasa indonesia', 'indonesia']],
  ['mandarin', ['mandarin', 'chinese', 'bahasa mandarin', 'tionghoa', 'cina', 'bahasa cina', 'putonghua']],
  ['japanese', ['japanese', 'jepang', 'bahasa jepang']],
  ['korean', ['korean', 'korea', 'bahasa korea']],
  ['german', ['german', 'jerman', 'bahasa jerman']],
  ['french', ['french', 'prancis', 'perancis', 'bahasa prancis']],
  ['spanish', ['spanish', 'spanyol', 'bahasa spanyol']],
  ['arabic', ['arabic', 'arab', 'bahasa arab']],
  ['dutch', ['dutch', 'belanda', 'bahasa belanda']],
  ['javanese', ['javanese', 'jawa', 'bahasa jawa']],
  ['malay', ['malay', 'melayu', 'bahasa melayu']],
  ['hindi', ['hindi']],
  ['thai', ['thai']],
  ['russian', ['russian', 'rusia']],
  ['portuguese', ['portuguese', 'portugis']],
  ['italian', ['italian', 'italia']],
  ['vietnamese', ['vietnamese']],
]

const ALIASES_LONGEST_FIRST = LANGUAGE_ALIASES.flatMap(([key, names]) => names.map((n) => [n, key] as const)).sort((a, b) => b[0].length - a[0].length)
const ALIAS_TO_KEY = new Map<string, string>(ALIASES_LONGEST_FIRST.map(([n, k]) => [n, k]))
const LANG_ALT = ALIASES_LONGEST_FIRST.map(([n]) => esc(n).replace(/ /g, '\\s+')).join('|')
const LANG_SEP = '(?:\\s*[,&/]\\s*(?:(?:and|dan)\\s+)?|\\s+(?:and|dan|or|atau|serta|plus)\\s+)'
const LANG_LIST = `(?:${LANG_ALT})(?![\\p{L}])(?:${LANG_SEP}(?:${LANG_ALT})(?![\\p{L}]))*`

const NATIVE_SRC = 'near-native|native(?:-level)?|natively|mother[- ]tongue|bilingual|penutur\\s+asli|bahasa\\s+ibu|dwibahasa'
const WORKING_SRC =
  'professional\\s+working\\s+proficiency|working\\s+proficiency|working\\s+knowledge|limited\\s+working|intermediate|conversational|comfortable\\s+working|cukup\\s+(?:lancar|mahir|fasih)|menengah'
const FLUENT_SRC =
  'fluent(?:ly)?|fluency|proficient(?:ly)?|(?<!basic\\s|limited\\s|elementary\\s|beginner\\s|minimal\\s|working\\s)proficiency|advanced|excellent\\s+command|strong\\s+command|full\\s+professional|professional[- ]level|business[- ]level|mahir|fasih|lancar'
const CLAIM_SRC = `${WORKING_SRC}|${NATIVE_SRC}|${FLUENT_SRC}`

const NATIVE_RE = new RegExp(`^(?:${NATIVE_SRC})$`, 'iu')
const WORKING_RE = new RegExp(`^(?:${WORKING_SRC})$`, 'iu')
const ID_CLAIM_RE = /^(?:mahir|fasih|lancar|penutur|dwibahasa|bahasa|cukup|menengah)/i

type ClaimClass = 'native' | 'fluent' | 'working'
const claimClass = (claim: string): ClaimClass => (NATIVE_RE.test(claim.trim()) ? 'native' : WORKING_RE.test(claim.trim()) ? 'working' : 'fluent')
/** Tingkat paling rendah (dari 5) yang membenarkan klaim kelas itu. */
const REQUIRED_LEVEL: Record<ClaimClass, number> = { native: 5, fluent: 4, working: 3 }

// Klaim sesudah kata sifat pada "fluent in ...": "fluent in English and Indonesian", "fasih berbahasa Inggris dan Indonesia".
const LANG_AFTER_RE = new RegExp(`(?<![\\p{L}-])(${CLAIM_SRC})(?![\\p{L}])((?:\\s+[\\p{L}'’-]+){0,3}?)\\s+(${LANG_LIST})`, 'giu')
// Klaim sesudah bahasa: "English fluently", "English and Indonesian are my native languages".
const BEFORE_FILL = '(?:\\s+(?:is|are|was|were|am|be|my|our|saya|adalah|sangat|very|really|also|both|quite|extremely|sudah|yang|which|that))*'
const LANG_BEFORE_RE = new RegExp(`(?<![\\p{L}])(${LANG_LIST})${BEFORE_FILL}\\s+(${CLAIM_SRC})(?![\\p{L}])`, 'giu')
const LANG_ITEM_RE = new RegExp(`(?<![\\p{L}])(${LANG_ALT})(?![\\p{L}])`, 'giu')
// Kata yang menandakan kalimat bukan klaim ("not fluent", "learning to be fluent", "belum fasih").
const NEGATION_RE = /(?:\b(?:not|never|no|without|yet|belum|tidak|bukan|kurang|learning|improving|improve|developing|aiming|aspire|toward|towards|become|becoming|reach|reaching|ingin|belajar|sedang|target|hope|hoping|goal)\b|n['’]t\b)[^.!?;]*$/i
// "fluent degree in English", "advanced English course": bukan klaim kemahiran.
const NOT_A_SKILL_FILLER = new Set(['degree', 'course', 'courses', 'study', 'studies', 'literature', 'class', 'classes', 'certificate', 'certification', 'major', 'minor', 'training', 'test', 'exam', 'score', 'program'])

export function languageKeyOf(name: unknown): string {
  const bare = norm(String(name ?? '').replace(/\(.*$/, ''))
  return ALIAS_TO_KEY.get(bare) ?? ALIAS_TO_KEY.get(bare.replace(/^bahasa /, '')) ?? bare
}

/** Bahasa dari baris `user_skills` (kategori `language`, atau nama bahasa yang dikenal). Tingkat kosong dianggap 3. */
export function languageFactsFromRows(rows: unknown): LanguageFact[] {
  if (!Array.isArray(rows)) return []
  const byKey = new Map<string, LanguageFact>()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    if (!name) continue
    const key = languageKeyOf(name)
    const known = ALIAS_TO_KEY.has(key)
    const category = typeof r.category === 'string' ? r.category : ''
    if (!/lang|bahasa/i.test(category) && !known) continue
    const n = Number(r.proficiency_level)
    const level = Number.isFinite(n) && n >= 1 ? Math.min(5, Math.round(n)) : 3
    const prev = byKey.get(key)
    if (!prev || level > prev.level) byKey.set(key, { name, key, level })
  }
  return [...byKey.values()]
}

const LEVEL_LABEL_EN: Record<number, string> = {
  5: 'native or fluent',
  4: 'fluent, professional proficiency',
  3: 'working proficiency (intermediate)',
  2: 'basic',
  1: 'basic (beginner)',
}

/** Baris prompt: daftar bahasa dengan tingkatnya. Kosong bila profil tidak punya bahasa. */
export function languagePromptLines(langs: LanguageFact[] | null | undefined): string[] {
  if (!langs || langs.length === 0) return []
  return [
    'Languages and proficiency (scale 1-5: 5 = native or fluent, 4 = fluent or professional, 3 = working or intermediate, 1-2 = basic):',
    ...langs.map((l) => `- ${l.name}: ${l.level} (${LEVEL_LABEL_EN[l.level] ?? 'working proficiency (intermediate)'})`),
  ]
}

interface LangMatch {
  start: number
  end: number
  claim: string
  cls: ClaimClass
  /** Nama bahasa seperti tertulis di teks. */
  surfaces: string[]
  form: 'after' | 'before'
  filler: string
}

function langMatches(text: string): LangMatch[] {
  const out: LangMatch[] = []
  const surfacesOf = (list: string): string[] => [...list.matchAll(LANG_ITEM_RE)].map((m) => m[1])
  for (const m of text.matchAll(LANG_AFTER_RE)) {
    const start = m.index ?? 0
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    const filler = (m[2] ?? '').trim()
    if (filler.split(/\s+/).some((w) => NOT_A_SKILL_FILLER.has(w.toLowerCase()))) continue
    out.push({ start, end: start + m[0].length, claim: m[1], cls: claimClass(m[1]), surfaces: surfacesOf(m[3]), form: 'after', filler })
  }
  for (const m of text.matchAll(LANG_BEFORE_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (out.some((o) => start < o.end && end > o.start)) continue
    if (NEGATION_RE.test(text.slice(Math.max(0, start - 40), start))) continue
    out.push({ start, end, claim: m[2], cls: claimClass(m[2]), surfaces: surfacesOf(m[1]), form: 'before', filler: '' })
  }
  return out.sort((a, b) => a.start - b.start)
}

function levelOf(langs: LanguageFact[], surface: string): number | null {
  const key = languageKeyOf(surface)
  const f = langs.find((l) => l.key === key)
  return f ? f.level : null
}

function languageViolations(sentence: string, langs: LanguageFact[]): ClaimGuardViolation[] {
  const out: ClaimGuardViolation[] = []
  for (const m of langMatches(sentence)) {
    for (const surface of m.surfaces) {
      const key = languageKeyOf(surface)
      const level = levelOf(langs, surface)
      const need = REQUIRED_LEVEL[m.cls]
      // Klaim "working" untuk bahasa yang tidak terdaftar tidak ditandai (kalimat netral seperti "comfortable working in English").
      if (level === null && m.cls === 'working') continue
      if (level !== null && level >= need) continue
      out.push({
        kind: 'language_level',
        sentence,
        claim: sentence.slice(m.start, m.end).trim(),
        code: `language:${key}:${m.cls}`,
        message:
          level === null
            ? `Kemahiran bahasa "${m.claim} ${surface}" tidak punya dasar: ${surface} tidak ada di daftar bahasa profilmu.`
            : `Kemahiran bahasa "${m.claim}" untuk ${surface} melebihi profilmu (tingkat ${level} dari 5).`,
      })
    }
  }
  return out
}

const COPULA_BEFORE = /(?:(?:\b(?:am|are|is|be|being|was|were|saya|adalah)|['’](?:m|re))\s+(?:(?:also|both|quite|very|highly|extremely|really|sangat|juga|cukup)\s+)*|(?:^|[.!?]\s+|\n\s*))$/i
const REWRITE_FILLER = new Set(['', 'in', 'of', 'at', 'with', 'dalam', 'berbahasa', 'bahasa', 'secara'])
const NOUN_AFTER = /^\s*(?:speaker|speakers|speaking|language|languages|communicator|communication|writer|writing|skills?|penutur|kemampuan)\b/i

function rewritePhrase(level: number, idText: boolean): string {
  if (idText) return level >= 4 ? 'fasih berbahasa' : level === 3 ? 'nyaman bekerja dalam bahasa' : 'memahami dasar bahasa'
  return level >= 4 ? 'fluent in' : level === 3 ? 'comfortable working in' : 'familiar with basic'
}

const joinList = (items: string[], idText: boolean): string =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${idText ? 'dan' : 'and'} ${items[items.length - 1]}`

/**
 * Tulis ulang klaim kemahiran yang melebihi profil, hanya untuk bentuk sederhana "<kopula> fluent in X and Y" ("I am fluent
 * in English and Indonesian" menjadi "I am fluent in Indonesian and comfortable working in English"). Bentuk lain, atau bahasa
 * yang tidak terdaftar, dibiarkan: pemanggil menolaknya lewat `findClaimGuardViolations`.
 */
export function rewriteLanguageOverclaims(text: string, langs: LanguageFact[] | null | undefined): { text: string; changed: boolean } {
  if (!langs || !text) return { text, changed: false }
  let out = text
  let changed = false
  const matches = langMatches(text).filter((m) => m.form === 'after').reverse()
  for (const m of matches) {
    const levels = m.surfaces.map((s) => levelOf(langs, s))
    if (levels.some((l) => l === null)) continue
    if (!levels.some((l) => (l as number) < REQUIRED_LEVEL[m.cls])) continue
    if (!REWRITE_FILLER.has(m.filler.toLowerCase())) continue
    if (!COPULA_BEFORE.test(text.slice(Math.max(0, m.start - 30), m.start))) continue
    if (NOUN_AFTER.test(text.slice(m.end, m.end + 20))) continue
    const idText = ID_CLAIM_RE.test(m.claim)
    // Kelompok per frasa, yang tingkatnya paling tinggi lebih dulu.
    const groups = new Map<string, { names: string[]; top: number }>()
    m.surfaces.forEach((surface, i) => {
      const level = levels[i] as number
      const phrase = rewritePhrase(level, idText)
      const name = idText ? surface.replace(/^bahasa\s+/i, '') : surface
      const g = groups.get(phrase) ?? { names: [], top: 0 }
      groups.set(phrase, { names: [...g.names, name], top: Math.max(g.top, level) })
    })
    let clause = joinList(
      [...groups].sort((a, b) => b[1].top - a[1].top).map(([phrase, g]) => `${phrase} ${joinList(g.names, idText)}`),
      idText
    )
    // Awal kalimat: huruf pertama kapital.
    if (/(?:^|[.!?]\s+|\n\s*)$/.test(text.slice(Math.max(0, m.start - 6), m.start)) || m.start === 0) clause = clause.charAt(0).toUpperCase() + clause.slice(1)
    out = `${out.slice(0, m.start)}${clause}${out.slice(m.end)}`
    changed = true
  }
  return { text: out, changed }
}

// ───────────────────────────────────────────────────────────── 2. tahun penghargaan dan publikasi

const YEAR_RE = /\b(?:19|20)\d{2}\b/g

/**
 * Tahun yang dipakai untuk satu penghargaan atau publikasi. Urutan: satu tahun di judul ("Hackathon 2026"), tahun di
 * deskripsi tepat di samping nama penyelenggara ("ICIC-APTIKOM 2026 (8 to 9 Oct 2026)"), lalu tahun `achievement_date`.
 * Tanggal isian 1 Januari sering hanya tahun tebakan, sedangkan deskripsi memuat tahun acara yang sebenarnya (BL-025).
 */
export function canonicalAchievementYear(row: { title?: unknown; issuer?: unknown; description?: unknown; achievement_date?: unknown }): string {
  const dateYear = /^(\d{4})/.exec(typeof row.achievement_date === 'string' ? row.achievement_date : '')?.[1] ?? ''
  const titleYears = [...new Set(String(row.title ?? '').match(YEAR_RE) ?? [])]
  if (titleYears.length === 1) return titleYears[0]
  const issuer = typeof row.issuer === 'string' ? row.issuer.trim() : ''
  const description = typeof row.description === 'string' ? row.description : ''
  if (issuer.length >= 3 && description) {
    const m = new RegExp(`${esc(issuer)}\\s*[\\s,(:-]\\s*((?:19|20)\\d{2})\\b`, 'i').exec(description)
    if (m) return m[1]
  }
  return dateYear
}

/**
 * Salinan baris penghargaan dengan `achievement_date` yang tahunnya sudah dikoreksi, untuk `buildAchievementLines`
 * (profile-context.ts mengambil tahun dari awal tanggal). Baris berbentuk teks dan baris yang tahunnya sudah benar
 * dikembalikan apa adanya.
 */
export function withCanonicalAchievementYears<T>(rows: T): T {
  if (!Array.isArray(rows)) return rows
  return rows.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw
    const r = raw as Record<string, unknown>
    const year = canonicalAchievementYear(r)
    const date = typeof r.achievement_date === 'string' ? r.achievement_date : ''
    if (!year || date.startsWith(year)) return raw
    return { ...r, achievement_date: `${year}${date.length > 4 ? date.slice(4) : '-01-01'}` }
  }) as unknown as T
}

/** Fakta tahun per penghargaan, untuk `findClaimGuardViolations`. Penyelenggara yang pendek (kurang dari 4 huruf) tidak jadi kunci. */
export function achievementYearFacts(rows: unknown): AchievementYearFact[] {
  if (!Array.isArray(rows)) return []
  const out: AchievementYearFact[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const title = typeof r.title === 'string' ? r.title.trim() : ''
    if (!title) continue
    const year = canonicalAchievementYear(r)
    if (!year) continue
    const keys = new Set<string>()
    const issuer = norm(String(r.issuer ?? ''))
    if (issuer.length >= 4) keys.add(issuer)
    const bareTitle = norm(title.replace(YEAR_RE, ' '))
    if (bareTitle.split(' ').length >= 2 && bareTitle.length >= 10) keys.add(bareTitle)
    if (keys.size > 0) out.push({ title, year, keys: [...keys] })
  }
  return out
}

interface KeyHit { fact: AchievementYearFact; start: number; end: number }

function achievementViolations(sentence: string, facts: AchievementYearFact[]): ClaimGuardViolation[] {
  // Teks dinormalkan dengan posisi: tanda baca menjadi spasi, jadi "ICIC-APTIKOM" dan "icic aptikom" sama.
  const flat = ` ${sentence.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ')} `
  const hits: KeyHit[] = []
  for (const fact of facts) {
    for (const key of fact.keys) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc(key).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'gu')
      for (const m of flat.matchAll(re)) hits.push({ fact, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length })
    }
  }
  if (hits.length === 0) return []
  // Kunci yang ada di dalam kunci lain pada posisi yang sama kalah ("aptikom" di dalam "icic aptikom").
  const specific = hits.filter((h) => !hits.some((o) => o !== h && o.start <= h.start && o.end >= h.end && (o.end - o.start) > (h.end - h.start)))
  const out: ClaimGuardViolation[] = []
  const seen = new Set<string>()
  for (const ym of flat.matchAll(YEAR_RE)) {
    const ys = ym.index ?? 0
    const ye = ys + ym[0].length
    const near = (h: KeyHit): number | null => {
      if (h.end <= ys && ys - h.end <= 30) return ys - h.end
      if (h.start >= ye && h.start - ye <= 12) return h.start - ye + 1000
      return null
    }
    const candidates = specific
      .map((h) => ({ h, d: near(h) }))
      .filter((c): c is { h: KeyHit; d: number } => c.d !== null)
      // Tahun milik kunci terdekat; kunci lain di antara kunci itu dan tahun mengambil tahunnya.
      .filter((c) => !specific.some((o) => o !== c.h && o.start >= c.h.end && o.end <= ys))
      .sort((a, b) => a.d - b.d)
    if (candidates.length === 0) continue
    const best = candidates[0].d
    const group = candidates.filter((c) => c.d === best).map((c) => c.h)
    if (group.some((h) => h.fact.year === ym[0])) continue
    const fact = group[0].fact
    const code = `achievement_year:${fact.keys[0]}:${ym[0]}`
    if (seen.has(code)) continue
    seen.add(code)
    out.push({
      kind: 'achievement_year',
      sentence,
      claim: `${fact.title} ${ym[0]}`,
      code,
      message: `Tahun "${ym[0]}" untuk "${fact.title}" tidak sesuai profilmu (${fact.year}).`,
    })
  }
  return out
}

// ───────────────────────────────────────────────────────────── 3. IPK dan pernyataan "tidak ada di profil"

export function gpaFactsFromRows(rows: unknown): GpaFact[] {
  if (!Array.isArray(rows)) return []
  const out: GpaFact[] = []
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const value = Number(String(r.gpa ?? '').replace(',', '.'))
    if (r.gpa === null || r.gpa === undefined || String(r.gpa).trim() === '' || !Number.isFinite(value) || value <= 0) continue
    const scale = Number(r.max_gpa)
    out.push({ value, scale: Number.isFinite(scale) && scale > 0 ? scale : 4 })
  }
  return out
}

/** Baris prompt pendidikan (paling banyak tiga), memuat IPK dan status studi supaya model tidak menyebutnya "tidak ada". */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function educationPromptLines(rows: unknown): string[] {
  if (!Array.isArray(rows)) return []
  const lines: string[] = []
  for (const raw of rows.slice(0, 3)) {
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')
    const degree = clean(r.degree)
    const field = clean(r.field_of_study)
    const school = clean(r.institution)
    if (!degree && !school) continue
    const start = r.start_year ? String(r.start_year) : ''
    const end = r.is_current === true ? 'present' : r.end_year ? String(r.end_year) : ''
    const gpa = gpaFactsFromRows([r])[0]
    const parts = [
      [degree, field && `in ${field}`].filter(Boolean).join(' '),
      school,
      start || end ? `${start || '?'} to ${end || '?'}` : '',
      r.is_current === true || r.end_year == null ? 'currently studying' : '',
      gpa ? `GPA ${gpa.value.toFixed(2)}/${gpa.scale.toFixed(2)}` : '',
    ].filter(Boolean)
    lines.push(`- ${parts.join(', ')}`)
  }
  return lines
}

const GPA_KEY = 'ipk|gpa|cgpa|ip\\s+kumulatif|indeks\\s+prestasi(?:\\s+kumulatif)?|grade\\s+point\\s+average|cumulative\\s+grade\\s+point\\s+average'
const GPA_NUM = '\\d{1,2}(?:[.,]\\d{1,2})'
const GPA_AFTER_RE = new RegExp(`\\b(?:${GPA_KEY})\\b([^\\d\\n]{0,24}?)(${GPA_NUM})(?!\\d)`, 'giu')
const GPA_BEFORE_RE = new RegExp(`(?<![\\d.,])(${GPA_NUM})(?:\\s*(?:/|dari|out of)\\s*\\d(?:[.,]\\d+)?)?\\s*(?:${GPA_KEY})\\b`, 'giu')
const REQUIREMENT_BEFORE = /minimal|minimum|\bmin\b|at least|syarat|requirement|required|di atas|above|setidaknya|paling rendah|threshold|batas|>=|≥|lebih dari|exceed/i
const REQUIREMENT_AFTER = /^\s*(?:or above|or higher|or better|or more|atau di atas(?:nya)?|atau lebih|ke atas|keatas|\+|and above|dan di atas)/i

function gpaViolations(sentence: string, facts: GpaFact[]): ClaimGuardViolation[] {
  const out: ClaimGuardViolation[] = []
  const check = (raw: string, between: string, afterIdx: number) => {
    if (REQUIREMENT_BEFORE.test(between) || REQUIREMENT_AFTER.test(sentence.slice(afterIdx, afterIdx + 16))) return
    const n = Number(raw.replace(',', '.'))
    if (!Number.isFinite(n)) return
    const ok = facts.some((f) => Math.abs(n - f.value) < 0.005 || Math.abs(n - Math.round(f.value * 10) / 10) < 0.005)
    if (ok) return
    out.push({
      kind: 'gpa',
      sentence,
      claim: raw,
      code: `gpa:${raw.replace(',', '.')}`,
      message:
        facts.length === 0
          ? `IPK ${raw} tidak ada di data pendidikanmu.`
          : `IPK ${raw} berbeda dari data pendidikanmu (${facts.map((f) => f.value.toFixed(2)).join(', ')}).`,
    })
  }
  // "Minimum GPA of 3.25/4.00" (syarat lowongan): kata syarat bisa tepat sebelum kata IPK atau GPA, atau di antaranya.
  for (const m of sentence.matchAll(GPA_AFTER_RE)) {
    const start = m.index ?? 0
    check(m[2], `${sentence.slice(Math.max(0, start - 14), start)} ${m[1]}`, start + m[0].length)
  }
  for (const m of sentence.matchAll(GPA_BEFORE_RE)) {
    const before = sentence.slice(Math.max(0, (m.index ?? 0) - 14), m.index ?? 0)
    check(m[1], before, (m.index ?? 0) + m[0].length)
  }
  return out
}

const MISSING_RE =
  /(?:tidak|belum)\s+(?:ada|tercantum|tertulis|ditemukan|disebutkan|dicantumkan|terdapat|tersedia)\s+(?:di|dalam|pada)\s+(?:profil|data|cv)|(?:not|isn['’]t|aren['’]t)\s+(?:listed|mentioned|found|stated|included|present|provided|available|shown|in)\s*(?:in|on|from)?\s*(?:the |your |his |her |their )?(?:candidate(?:'s)? )?(?:profile|data|cv|resume)|missing from (?:the |your )?(?:profile|data)/i
const EDUCATION_TOPIC = /status mahasiswa|tingkat akhir|fresh graduate|mahasiswa|pendidikan|education|degree|gelar|universitas|university|jurusan|lulus|graduat|student/i
const GPA_TOPIC = /\b(?:ipk|gpa|cgpa)\b/i

function missingFactViolations(sentence: string, facts: ClaimFacts): ClaimGuardViolation[] {
  if (!MISSING_RE.test(sentence)) return []
  const topics: string[] = []
  if (facts.gpa && facts.gpa.length > 0 && GPA_TOPIC.test(sentence)) topics.push('gpa')
  if (facts.hasEducation && EDUCATION_TOPIC.test(sentence)) topics.push('education')
  for (const l of facts.languages ?? []) {
    if (new RegExp(`(?<![\\p{L}])${esc(l.name)}(?![\\p{L}])`, 'iu').test(sentence)) topics.push(`language:${l.key}`)
  }
  if (topics.length === 0) return []
  return [
    {
      kind: 'missing_fact',
      sentence,
      claim: topics[0],
      code: `missing_fact:${topics[0]}`,
      message: `Kalimat menyebut data "${topics[0]}" tidak ada di profil, padahal ada.`,
    },
  ]
}

// ───────────────────────────────────────────────────────────── gabungan

/** Semua pelanggaran di `text`, kalimat demi kalimat. Pemeriksaan yang datanya `null` atau tidak diisi dilewati. */
export function findClaimGuardViolations(text: string, facts: ClaimFacts | null | undefined): ClaimGuardViolation[] {
  if (!facts || !text) return []
  const out: ClaimGuardViolation[] = []
  for (const sentence of text.split(SENTENCE_SPLIT).map((s) => s.trim()).filter(Boolean)) {
    if (facts.languages) out.push(...languageViolations(sentence, facts.languages))
    if (facts.gpa) out.push(...gpaViolations(sentence, facts.gpa))
    if (facts.achievements && facts.achievements.length > 0) out.push(...achievementViolations(sentence, facts.achievements))
    out.push(...missingFactViolations(sentence, facts))
  }
  return out
}

/** Tulis ulang yang bisa ditulis ulang (kemahiran bahasa), lalu laporkan sisanya. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function applyClaimGuards(text: string, facts: ClaimFacts | null | undefined): { text: string; rewritten: boolean; violations: ClaimGuardViolation[] } {
  if (!facts) return { text, rewritten: false, violations: [] }
  const r = facts.languages ? rewriteLanguageOverclaims(text, facts.languages) : { text, changed: false }
  let guarded = r.text
  if (facts.experience) {
    const tech = /\b(?:software|develop(?:er|ment)?|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|machine learning|QA|SDET|testing|engineer(?:ing)?|Python|JavaScript|programming|ERP|teknologi|perangkat lunak|pemrograman)\b/i
    guarded = guarded.split(/(\n|(?<=[.!?])\s+)/).map((part) => {
      if (!tech.test(part)) return part
      return part.replace(/\b(\d+(?:\.\d+)?)\s+(years?|tahun)(\s+(?:of\s+)?(?:work\s+)?(?:experience|pengalaman)|\s+pengalaman)/gi, (match, n: string, unit: string, suffix: string, offset: number) => {
        const following = part.slice(offset + match.length)
        if (!/^\s*,?\s*(?:across|in|with|mostly\s+in|and\s+I\s+work\s+in|di\s+bidang|dalam|sebagai)\b/i.test(following) || !tech.test(following)) return match
        if (Number(n) <= facts.experience!.relevantYears) return match
        const years = Math.floor(facts.experience!.relevantYears + 1 / 365)
        return years < 1 ? (unit.toLowerCase().startsWith('tahun') ? 'pengalaman' : 'experience') : (unit.toLowerCase().startsWith('tahun') ? `sekitar ${years} tahun${suffix}` : `about ${years} ${years === 1 ? 'year' : 'years'}${suffix}`)
      })
    }).join('')
  }
  for (const degree of facts.currentDegrees ?? []) {
    const pattern = new RegExp(`\\bI\\s+(?:hold|have\\s+earned|earned|graduated\\s+with)\\s+(a|an|my)\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    guarded = guarded.replace(pattern, 'I am currently pursuing $1 $2')
    const indonesian = new RegExp(`\\bSaya\\s+(?:memiliki|meraih|telah\\s+meraih|lulus\\s+dengan)\\s+gelar\\s+(${esc(degree)})(?![\\p{L}])`, 'giu')
    guarded = guarded.replace(indonesian, 'Saya sedang menempuh gelar $1')
  }
  guarded = guarded.replace(/,?\s+and I am still studying\b/gi, (m) => /currently pursuing/i.test(guarded) ? '' : m)
  return { text: guarded, rewritten: r.changed || guarded !== r.text, violations: findClaimGuardViolations(guarded, facts) }
}

/** Buang kalimat yang melanggar dari teks pendek seperti strategi (`aiNotes`). Paragraf dan jeda baris lain tidak berubah. */
export function dropViolatingSentences(text: string, violations: ClaimGuardViolation[]): string {
  if (violations.length === 0) return text
  const bad = new Set(violations.map((v) => v.sentence))
  return text
    .split('\n')
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/)
        .filter((s) => !bad.has(s.trim()))
        .join(' ')
    )
    .filter((line, i, all) => line.trim() !== '' || (all[i - 1]?.trim() ?? '') !== '')
    .join('\n')
    .trim()
}

/** Durations are unions of valid date ranges; unknown dates are excluded, never guessed. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function experienceFacts(rows: unknown): { totalYears: number; relevantYears: number } | null {
  if (!Array.isArray(rows)) return null
  if (rows.length > 0 && !rows.some((r) => r && typeof r === 'object' && ('role_title' in r || 'description' in r))) return null
  const all: Array<[number, number]> = []
  const technical: Array<[number, number]> = []
  const tech = /\b(?:software|developer|development|engineer|programmer|programming|full[- ]?stack|front[- ]?end|back[- ]?end|web\s?3|blockchain|AI|ML|QA|SDET|tester|testing|data|IT|informatics|information systems|teaching assistant IS|ERP|tech|system|lead dev)\b/i
  const nonTech = /\b(?:fitness coach|student staff|marketing office)\b/i
  const now = Date.now()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    const start = Date.parse(String(row.start_date ?? ''))
    const end = row.is_current === true ? now : Date.parse(String(row.end_date ?? ''))
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const interval: [number, number] = [start, Math.min(end, now)]
    if (interval[1] <= start) continue
    all.push(interval)
    const title = String(row.role_title ?? '')
    if (!nonTech.test(title) && tech.test(title + ' ' + String(row.description ?? ''))) technical.push(interval)
  }
  if (!all.length) return null
  const years = (intervals: Array<[number, number]>) => {
    intervals.sort((a, b) => a[0] - b[0])
    let total = 0, start = 0, end = 0
    for (const [a, b] of intervals) {
      if (a > end) { total += end - start; start = a; end = b } else end = Math.max(end, b)
    }
    return (total + end - start) / (365.2425 * 86400000)
  }
  return { totalYears: years(all), relevantYears: years(technical) }
}

/** Satu paket fakta dari baris database: `user_skills`, `education`, dan `achievements`. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function buildClaimFacts(rows: { skills?: unknown; education?: unknown; achievements?: unknown; workExperiences?: unknown }): ClaimFacts {
  const education = Array.isArray(rows.education) ? rows.education : []
  const experience = Array.isArray(rows.workExperiences) && rows.workExperiences.length ? experienceFacts(rows.workExperiences) : null
  const currentDegrees = education.filter((e: any) => e && (e.is_current === true || e.end_year == null)).map((e: any) => typeof e.degree === 'string' ? e.degree.trim() : '').filter(Boolean)
  return {
    languages: languageFactsFromRows(rows.skills),
    gpa: gpaFactsFromRows(education),
    achievements: achievementYearFacts(rows.achievements),
    hasEducation: education.length > 0,
    ...(experience ? { experience } : {}),
    ...(currentDegrees.length ? { currentDegrees } : {}),
  }
}

/** Aturan prompt (Bahasa Inggris, seperti prompt lain) sesuai data yang tersedia. */
// STATUS UAT-064: SELESAI | unit+integrasi LOLOS (tests/uat064-claim-guards.test.ts, tests/integration/uat064-claims.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Tulis ulang Mamikos & Ajaib pisahkan 3 thn total vs 1.3 thn teknis & "currently pursuing a B.Sc. ... GPA of 3.79/4.00", bukti vault 51) | BEKU: jangan ubah
export function claimGuardRules(facts: ClaimFacts | null | undefined): string[] {
  if (!facts) return []
  const rules: string[] = []
  if (facts.experience) rules.push(`Total work experience: ${facts.experience.totalYears.toFixed(1)} years; technical experience: ${facts.experience.relevantYears.toFixed(1)} years. Never attribute total work experience to a technical field; use only technical experience for technical claims.`)
  if (facts.currentDegrees?.length) rules.push('Currently studying (expected graduation unknown when no end year is provided). For degrees currently being studied, say currently pursuing; never claim to hold, have earned or have graduated with them.')
  if (facts.languages) {
    rules.push(
      facts.languages.length > 0
        ? 'Language ability: describe each language exactly at the level listed above. Say "fluent", "native" or "bilingual" only for level 4-5 ("native" only for level 5). Describe level 3 as working or intermediate proficiency, and level 1-2 as basic. Never mention a language that is not listed.'
        : 'Language ability: the candidate data lists no languages. Do not claim fluency or any proficiency level in any language.'
    )
  }
  if (facts.achievements && facts.achievements.length > 0) {
    rules.push('Dates: when you mention an award or publication, use the year shown for it in the achievements list. Never use a different year.')
  }
  if (facts.gpa || facts.hasEducation) {
    rules.push(
      'Education: if the candidate data lists education, a GPA or a student status, never say it is missing from the profile. State a GPA only exactly as listed. Never present a requirement from the job posting (for example a minimum GPA) as a fact about the candidate.'
    )
  }
  return rules
}

/** Kode alasan untuk daftar penolakan (mis. `reasons` pemeriksa esai). */
export const violationCodes = (violations: ClaimGuardViolation[]): string[] => [...new Set(violations.map((v) => v.code))]
