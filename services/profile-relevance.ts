/**
 * Kecocokan lowongan dengan profil untuk pencarian turunan profil (UAT-003 dibuka lagi, 4 Des 2026). Murni, tanpa akses basis data.
 *
 * Masalah: kueri turunan profil ("Web 3 Developer LLM pipelines Playwright JavaScript") berjalan dalam mode 'relevance', yaitu satu
 * token cukup. Dealls mengembalikan 0 untuk frasa utuh, jatuh ke pencarian per kata, dan kata "developer" saja meloloskan
 * "Footwear Developer (Mandarin Speaker)" dan "E-Learning Developer/Designer Intern". Kata jabatan umum (developer, engineer, staff,
 * intern, specialist, analyst, ...) ada di judul lowongan semua bidang, jadi tidak boleh meloloskan lowongan sendirian.
 *
 * Aturan di sini hanya dipakai untuk kueri turunan profil. Kata kunci yang diketik pengguna tetap memakai aturan lama
 * (matchesKeywords, mode 'title').
 *
 * Sebuah lowongan lolos bila punya sedikitnya satu penanda bidang dari profil:
 *  1. kata keluarga teknologi di JUDUL (software, web, frontend, backend, fullstack, QA, data engineer, golang, php, ...), hanya bila
 *     profil memang berbidang teknologi;
 *  2. nama skill profil di judul;
 *  3. nama skill teknologi profil di deskripsi atau daftar skill lowongan (skill umum seperti Excel dan API hanya dihitung di judul);
 *  4. kata jabatan profil yang bukan kata umum ("web" pada "Web 3 Developer", "admin" pada "Staf Admin") di judul.
 * Profil tanpa penanda apa pun (jabatan hanya kata umum, tanpa skill yang bisa dicari) tidak menyaring: tidak ada dasar menilainya.
 */
import { keywordTokens, matchesTitleKeywords, normalizeText } from '../mcp/shared/utils.js'
import { isSearchableSkill } from './profile-search-terms.js'

/** Jabatan dan skill profil yang dipakai menyusun kueri dan saringan. `skills` berurutan menurut prioritas dan sudah dibersihkan. */
export interface ProfileSearchTerms {
  title: string
  skills: string[]
}

/** Kata jabatan yang ada di judul lowongan semua bidang. Tidak pernah menjadi penanda bidang. */
const GENERIC_ROLE_WORDS: ReadonlySet<string> = new Set([
  'developer', 'developers', 'engineer', 'engineers', 'staff', 'staf', 'intern', 'interns', 'internship', 'magang', 'specialist', 'spesialis',
  'analyst', 'analis', 'officer', 'executive', 'manager', 'manajer', 'assistant', 'asisten', 'associate', 'coordinator', 'koordinator',
  'administrator', 'consultant', 'konsultan', 'supervisor', 'lead', 'head', 'senior', 'junior', 'trainee', 'fresh', 'fresher', 'graduate',
  'entry', 'level', 'representative', 'agent', 'operator', 'technician', 'teknisi', 'designer', 'desainer', 'researcher', 'architect',
  'advisor', 'director', 'leader', 'remote', 'contract', 'freelance', 'part', 'time', 'full', 'jr', 'sr', 'mid', 'pro', 'ii', 'iii', 'and',
])

/** Kata judul pekerjaan teknologi yang berdiri sendiri. */
const TECH_ROLE_WORDS: ReadonlySet<string> = new Set([
  'software', 'web', 'web3', 'frontend', 'backend', 'fullstack', 'android', 'ios', 'devops', 'devsecops', 'sre', 'qa', 'sdet', 'programmer', 'coder',
  'ai', 'ml', 'llm', 'nlp', 'cybersecurity', 'infosec', 'blockchain', 'embedded', 'firmware', 'iot', 'database', 'dba', 'sysadmin', 'it', 'wordpress',
])

/** Bahasa pemrograman dan kerangka kerja yang lazim jadi nama jabatan ("Golang Developer", "PHP Developer", "React Engineer"). */
const TECH_LANGUAGE_WORDS: ReadonlySet<string> = new Set([
  'golang', 'php', 'java', 'javascript', 'typescript', 'python', 'ruby', 'rails', 'kotlin', 'swift', 'rust', 'dotnet', 'nodejs', 'react', 'angular',
  'vue', 'nextjs', 'laravel', 'django', 'flask', 'flutter', 'dart', 'c#', 'c++', 'solidity', 'sql',
])

const DEV_WORDS: ReadonlySet<string> = new Set([
  'developer', 'developers', 'engineer', 'engineers', 'programmer', 'development', 'app', 'apps', 'application', 'applications', 'architect',
])
const DATA_PARTNER_WORDS: ReadonlySet<string> = new Set([
  'engineer', 'engineers', 'scientist', 'analyst', 'analytics', 'analysis', 'science', 'engineering', 'platform', 'warehouse', 'architect',
  'developer', 'governance', 'labeling', 'annotation', 'ai', 'ml', 'pipeline', 'infrastructure',
])
const SECURITY_PARTNER_WORDS: ReadonlySet<string> = new Set(['engineer', 'engineers', 'analyst', 'developer', 'architect', 'researcher'])
const NOT_DATA_WORDS: ReadonlySet<string> = new Set(['entry', 'input', 'encoder', 'operator'])

/** Kata yang menandai skill teknologi (untuk mengenali profil teknologi dan memilih skill yang boleh dicocokkan di deskripsi). */
const TECH_SKILL_WORDS: ReadonlySet<string> = new Set([
  ...TECH_LANGUAGE_WORDS, 'mysql', 'postgresql', 'postgres', 'mongodb', 'redis', 'svelte', 'nuxtjs', 'express', 'nestjs', 'spring', 'fastapi', 'html', 'html5',
  'css', 'css3', 'tailwind', 'docker', 'kubernetes', 'aws', 'azure', 'gcp', 'linux', 'terraform', 'supabase', 'firebase', 'graphql', 'playwright',
  'selenium', 'cypress', 'jest', 'junit', 'appium', 'postman', 'pytorch', 'tensorflow', 'pandas', 'numpy', 'xgboost', 'scikit-learn', 'langchain',
  'openai', 'llm', 'nlp', 'web3', 'blockchain', 'ethereum', 'mcp', 'git', 'github', 'api', 'hacking', 'pentest', 'cybersecurity', 'devops',
  'machine', 'oracle', 'laravel', 'prisma', 'webhooks',
])

/** Skill yang ada di deskripsi banyak lowongan non-teknologi: hanya dihitung bila muncul di JUDUL. */
const WEAK_BODY_SKILLS: ReadonlySet<string> = new Set([
  'excel', 'microsoft excel', 'api', 'rest api', 'git', 'github', 'testing', 'ui', 'ux', 'ui design', 'ux design', 'seo', 'sem', 'social media',
  'canva', 'capcut', 'html', 'html5', 'css', 'css3', 'webhooks', 'mcp', 'machine',
])

/** Penyamaan penulisan yang lazim di judul dan skill: front-end, full stack, Web 3, Java Script, Node.js, React.js, .NET. */
function canonicalText(raw: unknown): string {
  return normalizeText(raw)
    .replace(/\bfront[\s-]end\b/g, 'frontend')
    .replace(/\bback[\s-]end\b/g, 'backend')
    .replace(/\bfull[\s-]stack\b/g, 'fullstack')
    .replace(/\bquality assurance\b/g, 'qa')
    .replace(/\bweb[\s-]?3(?:\.0)?\b/g, 'web3')
    .replace(/\bjava[\s-]script\b/g, 'javascript')
    .replace(/\btype[\s-]script\b/g, 'typescript')
    .replace(/\b(react|vue|angular)[\s.-]?js\b/g, '$1')
    .replace(/\b(node|next|nuxt|nest)[\s.-]?js\b/g, '$1js')
    .replace(/\basp\.net\b|(?<![a-z0-9])\.net\b/g, 'dotnet')
    .replace(/\bgo lang\b/g, 'golang')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Kata teks sesudah penyamaan penulisan. Kata dipisah spasi, titik, garis miring, dan tanda hubung; "c#" dan "c++" tetap utuh. */
function wordsOf(raw: unknown): string[] {
  return canonicalText(raw).split(/[\s./-]+/).filter(Boolean)
}

/** Teks berbentuk " kata kata kata " supaya frasa bisa dicari sebagai kata utuh dengan includes. */
function padded(words: readonly string[]): string {
  return ` ${words.join(' ')} `
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/** Judul memuat kata keluarga teknologi. "mobile", "cloud", "data", dan "security" butuh kata pendamping supaya "Data Entry" dan "Security Guard" tidak lolos. */
export function hasTechTitleWord(title: unknown): boolean {
  const words = wordsOf(title)
  if (words.length === 0) return false
  const has = (set: ReadonlySet<string>) => words.some((w) => set.has(w))
  if (words.some((w) => TECH_ROLE_WORDS.has(w) || TECH_LANGUAGE_WORDS.has(w))) return true
  const text = padded(words)
  if (text.includes(' machine learning ') || text.includes(' deep learning ') || text.includes(' artificial intelligence ') || text.includes(' smart contract ')) return true
  if (text.includes(' cyber security ') || text.includes(' information security ')) return true
  if (words.includes('mobile') && has(DEV_WORDS)) return true
  if (words.includes('cloud') && (has(DEV_WORDS) || words.includes('administrator') || words.includes('consultant'))) return true
  if (words.includes('data') && has(DATA_PARTNER_WORDS) && !has(NOT_DATA_WORDS)) return true
  if (words.includes('security') && has(SECURITY_PARTNER_WORDS)) return true
  return false
}

interface SkillTerm {
  name: string
  /** Frasa (sudah disamakan penulisannya) yang dicari di judul. */
  titlePhrases: string[]
  /** Frasa yang dicari di deskripsi dan daftar skill lowongan; kosong bila skill ini terlalu umum untuk dicocokkan di sana. */
  bodyPhrases: string[]
  tech: boolean
}

/** Nama skill tanpa nomor versi ("React 19" -> "react", "TimesFM 2.5" -> "timesfm"); "Go" menjadi "golang" karena "go" kata biasa. */
function skillBase(name: string): string {
  const base = canonicalText(name).replace(/\s+v?\d+(?:\.\d+)*$/, '').trim()
  return base === 'go' ? 'golang' : base
}

function buildSkillTerm(name: string): SkillTerm | null {
  const base = skillBase(name)
  if (base.length < 2) return null
  const words = base.split(/[\s]+/)
  const techWords = words.filter((w) => w.length >= 3 && TECH_SKILL_WORDS.has(w) && !WEAK_BODY_SKILLS.has(w))
  const tech = words.some((w) => TECH_SKILL_WORDS.has(w))
  const phrases = [...new Set([base, ...techWords])]
  const weak = WEAK_BODY_SKILLS.has(base)
  const bodyOk = !weak && (tech || isSearchableSkill(base))
  return { name, titlePhrases: phrases, bodyPhrases: bodyOk ? phrases.filter((p) => !WEAK_BODY_SKILLS.has(p)) : [], tech }
}

export interface ProfileFit {
  pass: boolean
  /** Makin besar makin cocok: skill di judul 3, skill di deskripsi 1, kata keluarga teknologi di judul 2, kata jabatan profil di judul 2. */
  score: number
}

export interface ProfileFilter {
  /** False bila profil tidak punya penanda bidang: tidak ada dasar menilai, jadi tidak ada lowongan yang dibuang. */
  active: boolean
  tech: boolean
  /** Kata jabatan profil yang bukan kata umum ("web" pada "Web 3 Developer"). */
  domainTokens: string[]
  fit(job: { title?: string; description?: string; skills?: string[] }): ProfileFit
}

/** Token jabatan yang membedakan bidang: bukan kata umum, bukan angka. */
export function profileDomainTokens(title: string): string[] {
  return keywordTokens(title).filter((t) => !GENERIC_ROLE_WORDS.has(t) && !/^\d+$/.test(t))
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Susun saringan dari jabatan dan skill profil. Skill yang tidak bisa dibentuk menjadi istilah (satu huruf) dilewati.
 * Profil dianggap berbidang teknologi bila jabatannya memuat kata keluarga teknologi, atau sedikitnya dua dari tiga skill
 * teratas berupa teknologi, atau jabatannya tanpa kata bidang sama sekali sementara ada skill teknologi (jabatan hanya "Developer").
 */
export function buildProfileFilter(terms: ProfileSearchTerms): ProfileFilter {
  const skillTerms = terms.skills.map(buildSkillTerm).filter((t): t is SkillTerm => t !== null)
  const domainTokens = profileDomainTokens(terms.title)
  const topTech = skillTerms.slice(0, 3).filter((t) => t.tech).length
  const tech = hasTechTitleWord(terms.title) || topTech >= 2 || (domainTokens.length === 0 && skillTerms.some((t) => t.tech))
  const active = tech || domainTokens.length > 0 || skillTerms.length > 0

  const fit = (job: { title?: string; description?: string; skills?: string[] }): ProfileFit => {
    const titleText = padded(wordsOf(job.title))
    const bodyText = padded(wordsOf([job.description, ...(Array.isArray(job.skills) ? job.skills : [])].filter(Boolean).join(' ')))
    // Lowongan tanpa judul dan deskripsi tidak bisa dinilai: dibiarkan lewat (sama dengan matchesPortalKeywords), skornya 0 sehingga di bawah.
    if (!active || (titleText.trim() === '' && bodyText.trim() === '')) return { pass: true, score: 0 }
    let score = 0
    if (tech && hasTechTitleWord(job.title)) score += 2
    for (const s of skillTerms) {
      if (s.titlePhrases.some((p) => titleText.includes(` ${p} `))) score += 3
      else if (s.bodyPhrases.some((p) => bodyText.includes(` ${p} `))) score += 1
    }
    for (const token of domainTokens) {
      if (matchesTitleKeywords(job.title, token, 'relevance')) score += 2
    }
    return { pass: score > 0, score }
  }
  return { active, tech, domainTokens, fit }
}

/** Banyak kueri portal paling banyak per halaman untuk satu pencarian turunan profil (satu permintaan per kueri). */
export const MAX_PROFILE_QUERIES = 6
/** Banyak skill teratas yang dicari satu per satu (dipotong lagi oleh batas MAX_PROFILE_QUERIES bersama kueri jabatan). */
export const PROFILE_QUERY_SKILLS = 4

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Bahasa dan kerangka kerja yang paling sering menjadi bagian JUDUL lowongan di portal Indonesia ("Java Developer", "PHP Developer",
 * "Golang Developer"), dari yang paling sering. Portal seperti Dealls hanya mencari di judul, jadi skill ini menghasilkan lowongan,
 * sedangkan "LLM" atau "JavaScript" hampir selalu 0 (uji langsung 4 Des 2026: java 3, golang 2, php 1, react 1; javascript, python,
 * typescript, llm 0). Dipakai sebagai penentu urutan antara skill dengan tingkat kemahiran sama (deriveProfileSearchTerms).
 */
const TITLE_SKILL_PRIORITY: readonly string[] = [
  'java', 'php', 'golang', 'python', 'react', 'laravel', 'nodejs', 'dotnet', 'flutter', 'kotlin', 'swift', 'angular', 'vue', 'nextjs', 'django',
  'ruby', 'rust', 'c#', 'solidity', 'javascript', 'typescript', 'sql',
]

/** Urutan skill sebagai kueri judul: makin kecil makin sering muncul di judul lowongan; skill di luar daftar mendapat nilai terbesar. */
export function titleSkillPriority(name: string): number {
  const words = skillBase(name).split(/\s+/)
  const hit = words.map((w) => TITLE_SKILL_PRIORITY.indexOf(w)).filter((i) => i >= 0)
  return hit.length > 0 ? Math.min(...hit) : TITLE_SKILL_PRIORITY.length
}

/** Kueri portal untuk satu skill: "React 19" dicari "react", "LLM pipelines" dicari "llm" (kata teknologinya), skill lain apa adanya tanpa versi. */
function skillQuery(name: string): string {
  const term = buildSkillTerm(name)
  if (!term) return ''
  const base = skillBase(name)
  const single = term.titlePhrases.find((p) => p !== base && !p.includes(' '))
  return base.includes(' ') && single ? single : base
}

// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/profile-relevance-uat003b.test.ts, tests/integration/search-profile-uat003b.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
/**
 * Daftar kueri yang dikirim ke satu portal untuk pencarian turunan profil, berurutan menurut prioritas, tanpa duplikat:
 *  1. jabatan profil apa adanya ("Web 3 Developer");
 *  2. "Software Engineer" bila profil berbidang teknologi dan jabatannya developer/engineer/programmer: padanan jabatan yang paling
 *     sering dipakai lowongan (uji langsung 4 Des 2026: Dealls menjawab 12 lowongan perangkat lunak, sedangkan "Web Developer" 0);
 *  3. kata bidang jabatan sendirian ("web"), hanya bila jabatan lebih dari satu kata dan hanya satu kata bidangnya;
 *  4. tiap skill teratas satu per satu.
 * Kata umum seperti "developer" tidak pernah dikirim sendirian: portal mencocokkannya secara longgar ("development") dan membawa
 * ratusan lowongan semua bidang. Sisa saringan ada di buildProfileFilter.
 */
export function buildProfileQueryPlan(terms: ProfileSearchTerms, max = MAX_PROFILE_QUERIES): string[] {
  const filter = buildProfileFilter(terms)
  const out: string[] = []
  const seen = new Set<string>()
  const add = (q: string) => {
    const query = q.replace(/\s+/g, ' ').trim()
    const key = query.toLowerCase()
    if (!query || seen.has(key)) return
    seen.add(key)
    out.push(query)
  }
  add(terms.title)
  const titleWords = wordsOf(terms.title)
  const asksDeveloper = titleWords.some((w) => w === 'developer' || w === 'engineer' || w === 'programmer')
  if (filter.tech && asksDeveloper) add('Software Engineer')
  // "software" sendirian terlalu luas dan sudah tercakup "Software Engineer" di atas.
  if (keywordTokens(terms.title).length >= 2 && filter.domainTokens.length === 1 && filter.domainTokens[0] !== 'software') add(filter.domainTokens[0])
  for (const skill of terms.skills.slice(0, PROFILE_QUERY_SKILLS)) add(skillQuery(skill))
  return out.slice(0, Math.max(1, max))
}
