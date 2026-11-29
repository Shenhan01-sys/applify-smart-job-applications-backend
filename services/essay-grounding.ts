import { AMBIGUOUS_SKILL_TOKENS, hasWholeToken, synonymsOf } from './skill-tokens.js'

/**
 * Pemeriksaan landasan fakta untuk jawaban esai atau teks terbuka buatan model. Deterministik, tanpa panggilan model:
 * klaim diambil dari jawaban (lama pengalaman, ukuran tim, kepemimpinan, nama teknologi, gelar magister atau doktor,
 * sertifikasi, dan nama diri berhuruf kapital seperti perusahaan) lalu dicocokkan dengan teks fakta kandidat
 * (skill, pengalaman, pendidikan, sertifikasi, ringkasan, jawaban tersimpan). Satu klaim yang tidak punya dasar membuat
 * seluruh jawaban ditolak: kolomnya kembali menjadi pertanyaan untuk pengguna.
 *
 * Aturan proyek: jangan mengarang klaim yang tidak didukung profil.
 */

export interface GroundingInput {
  /** Jawaban yang akan diisikan (token sudah diganti nilainya). */
  answer: string
  /** Seluruh teks fakta kandidat (huruf bebas). */
  factsText: string
  /** Teks lowongan yang boleh disebut jawaban tanpa menjadi klaim kandidat: judul, perusahaan, lokasi. */
  jobText?: string
  /** Pertanyaan yang boleh menjadi dasar klaim lama pengalaman (angka dari profil). */
  allowedYears?: readonly number[]
  /** Label kolom: jawaban angka polos untuk pertanyaan lama pengalaman dihitung sebagai klaim tahun. */
  question?: string
}

export interface GroundingResult {
  ok: boolean
  /** Kode alasan penolakan, mis. `years:5`, `team_size:10`, `leadership:lead`, `tech:kubernetes`, `name:Google`. */
  reasons: string[]
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  fifteen: 15, twenty: 20, thirty: 30,
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10, sebelas: 11,
  'dua belas': 12, 'lima belas': 15, 'dua puluh': 20, 'tiga puluh': 30,
}
const NUMBER_WORD_ALT = Object.keys(NUMBER_WORDS)
  .sort((a, b) => b.length - a.length)
  .join('|')
const COUNT = `(\\d{1,3}(?:[.,]\\d)?|${NUMBER_WORD_ALT})`

const toCount = (raw: string): number | null => {
  const t = raw.trim().toLowerCase()
  if (t in NUMBER_WORDS) return NUMBER_WORDS[t]
  const n = Number(t.replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

const YEARS_RE = new RegExp(`\\b${COUNT}\\s*\\+?\\s*(?:-\\s*)?(?:years?|yrs?|tahun|thn)\\b`, 'gi')
const DECADE_RE = /\b(?:a|one|satu|more than a|over a)\s+(?:decade|dekade|dasawarsa)\b|\b(?:decades|puluhan tahun)\b/gi

/** Lama pengalaman yang disebut teks ("5 years", "two years", "10+ yrs", "5 tahun", "a decade"). */
export function extractYearClaims(text: string): number[] {
  const out: number[] = []
  for (const m of text.matchAll(YEARS_RE)) {
    const n = toCount(m[1])
    if (n !== null) out.push(n)
  }
  if (DECADE_RE.test(text)) out.push(10)
  DECADE_RE.lastIndex = 0
  return out
}

const TEAM_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:team|group|squad|department|tim|divisi)\\s+(?:of|beranggotakan|dengan)\\s+(?:about |around |approximately |roughly |sekitar )?${COUNT}\\b`, 'gi'),
  new RegExp(`\\b${COUNT}[- ](?:person|people|member|engineer|developer|staff|orang|anggota|karyawan|employee)s?\\s+(?:team|tim)\\b`, 'gi'),
  new RegExp(
    `\\b(?:led|lead|leading|managed|managing|supervised|supervising|oversaw|mentored|directed|memimpin|mengelola|mengawasi|membimbing)\\s+(?:a\\s+|an\\s+|the\\s+)?(?:team\\s+of\\s+)?${COUNT}\\s+(?:people|persons?|members?|engineers?|developers?|staff|reports|orang|anggota|karyawan|employees?|interns?)\\b`,
    'gi'
  ),
  new RegExp(`\\b${COUNT}\\s+(?:direct reports|team members|people reporting)\\b`, 'gi'),
]

/** Ukuran tim yang disebut teks ("team of 10", "10-person team", "led 8 engineers"). */
export function extractTeamSizeClaims(text: string): number[] {
  const out: number[] = []
  for (const re of TEAM_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const n = toCount(m[1])
      if (n !== null) out.push(n)
    }
  }
  return [...new Set(out)]
}

/**
 * Kelompok klaim kepemimpinan. Klaim di jawaban harus punya kelompok yang sama di fakta kandidat. Kata kerja ("led",
 * "managed") selalu dihitung; kata benda ("manager", "founder") hanya bila dikaitkan dengan penulis ("I was a manager",
 * "as team lead"), supaya "hiring manager" tidak dianggap klaim.
 */
const LEADERSHIP_VERBS: ReadonlyArray<readonly [string, string]> = [
  ['lead', 'led|headed|memimpin|dipimpin|mengepalai|lead(?:s|ing)?\\s+(?:a|an|the|my|our|teams?|projects?|developers?|engineers?|squads?|initiatives?)'],
  ['manage', 'managed|managing|supervised|supervising|oversaw|overseeing|mengelola|mengawasi'],
  ['mentor', 'mentored|mentoring|membimbing'],
  ['found', 'founded|co-?founded|mendirikan'],
  ['direct', 'directed|spearhead(?:ed|ing)?|mengkoordinasi'],
]
const LEADERSHIP_NOUNS: ReadonlyArray<readonly [string, string]> = [
  ['lead', 'leader|team lead|tech lead|head of [\\w-]+|ketua|kepala|pemimpin'],
  ['manage', 'manager|manajer|supervisor'],
  ['mentor', 'mentor|pembimbing'],
  ['found', 'founder|co-?founder|pendiri'],
  ['direct', 'director|koordinator'],
]
/** "I was a ...", "as a ...", "sebagai ...": penulis menyebut dirinya memegang peran itu. */
const ROLE_PREFIX = "(?:\\bi['’]m\\b|\\bi\\s+(?:am|was|have been|served as|worked as|acted as)\\b|\\bas\\b|\\bsebagai\\b|\\bsaya\\s+(?:adalah|pernah menjadi|menjabat))\\s+(?:an?\\s+|the\\s+)?(?:[\\w-]+\\s+){0,2}"
const LEADERSHIP_EXPERIENCE_RE = /\b(?:my|strong|proven|extensive|years of)\s+(?:[\w-]+\s+){0,2}leadership\b/i

function leadershipGroups(text: string): Set<string> {
  const out = new Set<string>()
  for (const [group, alt] of LEADERSHIP_VERBS) if (new RegExp(`\\b(?:${alt})\\b`, 'i').test(text)) out.add(group)
  for (const [group, alt] of LEADERSHIP_NOUNS) if (new RegExp(`${ROLE_PREFIX}(?:${alt})\\b`, 'i').test(text)) out.add(group)
  if (LEADERSHIP_EXPERIENCE_RE.test(text)) out.add('lead')
  return out
}

/** Nama teknologi yang jelas (huruf kecil). Token ambigu ("go", "r", "react", "spring") tidak masuk: ditangkap pemeriksaan nama diri. */
const TECH_NAMES: readonly string[] = [
  'python', 'java', 'javascript', 'typescript', 'golang', 'rust', 'kotlin', 'scala', 'ruby', 'php', 'perl', 'haskell', 'elixir', 'erlang', 'clojure',
  'matlab', 'objective-c', 'c++', 'c#', 'f#', 'bash', 'powershell', 'solidity', 'sql', 'plsql', 'html', 'css', 'sass', 'graphql',
  'angular', 'vue', 'svelte', 'next.js', 'nextjs', 'nuxt', 'node.js', 'nodejs', 'nestjs', 'django', 'flask', 'fastapi', 'spring boot', 'laravel', 'symfony',
  'ruby on rails', 'asp.net', '.net', 'flutter', 'react native', 'jquery', 'bootstrap', 'tailwind', 'redux', 'gatsby',
  'tensorflow', 'pytorch', 'keras', 'scikit-learn', 'sklearn', 'pandas', 'numpy', 'scipy', 'matplotlib', 'pyspark', 'hadoop', 'airflow', 'kafka', 'dbt',
  'snowflake', 'bigquery', 'redshift', 'databricks', 'tableau', 'power bi', 'opencv', 'huggingface', 'langchain', 'openai', 'llm', 'nlp', 'xgboost',
  'jupyter', 'mlflow',
  'aws', 'gcp', 'azure', 'docker', 'kubernetes', 'k8s', 'terraform', 'ansible', 'jenkins', 'gitlab', 'github actions', 'circleci', 'linux', 'nginx', 'apache',
  'redis', 'postgresql', 'postgres', 'mysql', 'mongodb', 'sqlite', 'oracle', 'cassandra', 'elasticsearch', 'rabbitmq', 'grpc', 'firebase', 'supabase',
  'heroku', 'vercel', 'cloudflare', 'prometheus', 'grafana', 'datadog',
  'git', 'github', 'jira', 'figma', 'salesforce', 'photoshop', 'autocad', 'solidworks',
]

const MASTER_RE = /\b(?:master(?:'s|’s|s)|master\s+(?:of|degree|in|program)|m\.?sc|m\.?eng|mba|magister|s2)\b/i
const DOCTOR_RE = /\b(?:ph\.?d|doctorate|doctoral|doktor|s3)\b/i
const CERT_RE = /\b(?:certified|certifications?|certificates?|sertifikasi|sertifikat|bersertifikat|licensed|lisensi)\b/i

/** Kata berhuruf kapital di tengah kalimat yang lazim dan bukan nama perusahaan atau produk. */
const COMMON_CAPITALISED = new Set([
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'januari', 'februari', 'maret', 'mei', 'juni', 'juli', 'agustus', 'oktober', 'desember',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu',
  'indonesia', 'indonesian', 'english', 'bahasa', 'inggris', 'yes', 'no', 'anda', 'kamu', 'kalian', 'saya', 'kami', 'kita', 'bapak', 'ibu', 'api', 'sdk', 'cto', 'ceo', 'saas', 'kpi', 'okr', 'roi', 'dear', 'regards', 'sincerely', 'thanks', 'thank', 'terima', 'kasih',
])

const maskPhrases = (text: string, phrases: readonly string[]): string => {
  let out = text
  for (const p of phrases) {
    const t = p.trim()
    if (t.length >= 3) out = out.replace(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ')
  }
  return out
}

/** Kata berhuruf kapital (atau singkatan huruf besar) di tengah kalimat: kandidat nama perusahaan, produk, atau sertifikasi. */
function capitalisedNames(text: string): string[] {
  const out: string[] = []
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const tokens = sentence.split(/[\s,;:()"“”]+/).filter(Boolean)
    tokens.forEach((raw, i) => {
      // Awal kalimat panjang selalu berhuruf kapital; kalimat sangat pendek (jawaban kolom) diperiksa seluruhnya.
      if (i === 0 && tokens.length > 3) return
      const word = raw.replace(/['’]s$/i, '').replace(/[.!?'’]+$/g, '')
      if (word.length < 3) return
      const isName = /^[A-Z][A-Za-z0-9&+#-]{2,}$/.test(word) || /^[A-Z]{2,}[0-9]*$/.test(word)
      if (!isName || COMMON_CAPITALISED.has(word.toLowerCase())) return
      out.push(word)
    })
  }
  return [...new Set(out)]
}

/** `name` (huruf kecil) atau padanannya ada di teks (huruf kecil) sebagai token utuh. */
const mentioned = (corpusLower: string, nameLower: string): boolean => synonymsOf(nameLower).some((n) => hasWholeToken(corpusLower, n))

export function checkEssayGrounding(input: GroundingInput): GroundingResult {
  const reasons: string[] = []
  const facts = input.factsText.toLowerCase()
  const allowedCorpus = `${facts} ${String(input.jobText ?? '').toLowerCase()}`
  // Nama peran dan perusahaan yang dilamar boleh disebut: dibuang dari teks yang diperiksa supaya "Team Lead" pada judul
  // lowongan tidak dianggap klaim kepemimpinan.
  const jobPhrases = String(input.jobText ?? '').split(/[|\n]+/)
  // Tautan dan alamat email bukan klaim (kolom URL dijaga di tempat lain); nama situs di dalamnya tidak dihitung sebagai teknologi.
  const answer = maskPhrases(input.answer, jobPhrases).replace(/\bhttps?:\/\/\S+|\bwww\.\S+|\b[\w.+-]+@[\w-]+\.[\w.-]+/gi, ' ')
  const answerLower = answer.toLowerCase()

  // 1. Lama pengalaman: angka harus sama dengan data profil atau tertulis di fakta ("N years").
  const bare = /^\s*(\d{1,2})(?:[.,]\d)?\s*\+?\s*$/.exec(input.answer)
  const yearsClaims = extractYearClaims(answer)
  if (bare && /\b(?:years?|tahun)\b/i.test(input.question ?? '') && /\b(?:experience|pengalaman)\b/i.test(input.question ?? '')) yearsClaims.push(Number(bare[1]))
  const allowedYears = new Set<number>([...(input.allowedYears ?? []), ...extractYearClaims(input.factsText)])
  for (const n of yearsClaims) if (!allowedYears.has(n)) reasons.push(`years:${n}`)

  // 2. Ukuran tim: angka yang sama harus tertulis di fakta sebagai ukuran tim.
  const allowedTeams = new Set(extractTeamSizeClaims(input.factsText))
  for (const n of extractTeamSizeClaims(answer)) if (!allowedTeams.has(n)) reasons.push(`team_size:${n}`)

  // 3. Kepemimpinan: kelompoknya harus ada di fakta.
  const factGroups = leadershipGroups(input.factsText)
  for (const g of leadershipGroups(answer)) if (!factGroups.has(g)) reasons.push(`leadership:${g}`)

  // 4. Nama teknologi yang jelas.
  for (const tech of TECH_NAMES) {
    if (AMBIGUOUS_SKILL_TOKENS.has(tech)) continue
    if (hasWholeToken(answerLower, tech) && !mentioned(allowedCorpus, tech)) reasons.push(`tech:${tech}`)
  }

  // 5. Gelar magister atau doktor, dan sertifikasi.
  if (MASTER_RE.test(answer) && !MASTER_RE.test(input.factsText)) reasons.push('degree:master')
  if (DOCTOR_RE.test(answer) && !DOCTOR_RE.test(input.factsText)) reasons.push('degree:doctor')
  if (CERT_RE.test(answer) && !CERT_RE.test(input.factsText)) reasons.push('certification')

  // 6. Nama diri berhuruf kapital (perusahaan, produk, sertifikasi) yang tidak ada di fakta atau lowongan.
  for (const name of capitalisedNames(answer)) {
    const lower = name.toLowerCase()
    if (reasons.includes(`tech:${lower}`)) continue
    if (!mentioned(allowedCorpus, lower)) reasons.push(`name:${name}`)
  }

  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] }
}
