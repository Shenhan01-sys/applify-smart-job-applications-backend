/*
 * =====================================================================================================
 * services/profile-relevance.ts  |  KECOCOKAN LOWONGAN DENGAN PROFIL (pencarian turunan profil)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Saat pengguna menekan "Cari lowongan baru" TANPA mengetik kata kunci, Applify menurunkan kueri dari profil
 *   (jabatan dan skill). Kata jabatan umum seperti "developer" ada di judul lowongan semua bidang, sehingga pencarian
 *   longgar di portal meloloskan lowongan tidak relevan ("Footwear Developer"). File ini menyediakan dua hal:
 *   (1) rencana kueri: kueri apa saja yang dikirim ke tiap portal (buildProfileQueryPlan), dan
 *   (2) saringan kecocokan: skor dan lolos/tidak tiap lowongan terhadap profil (buildProfileFilter).
 *   Semuanya fungsi murni (tanpa database dan jaringan).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipakai oleh services/job-aggregation.service.ts (aggregateJobs memanggil buildProfileFilter dan buildProfileQueryPlan,
 *   lalu memfilter hasil dengan filter.fit) dan services/automation.service.ts (menyusun ProfileSearchTerms dari profil
 *   dan memakai titleSkillPriority). Rute pemicunya: POST /api/automation/search di api/routes/automation.ts (searchJobs).
 *   File ini memanggil mcp/shared/utils.ts (keywordTokens, matchesTitleKeywords, normalizeText) dan
 *   services/profile-search-terms.ts (isSearchableSkill). Tes: mcp/__tests__/profile-relevance-uat003b.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip query scope + scoring pada hasil pencarian (seperti Laravel Scout dengan relevansi sederhana), tetapi ditulis
 *   sebagai fungsi biasa karena sumber datanya portal eksternal, bukan tabel lokal.
 *
 * DAFTAR ISI
 *   ProfileSearchTerms, GENERIC_ROLE_WORDS, TECH_ROLE_WORDS, TECH_LANGUAGE_WORDS, TECH_SKILL_WORDS, WEAK_BODY_SKILLS   data
 *   canonicalText(), wordsOf(), padded()    penyamaan penulisan dan pemecahan kata
 *   hasTechTitleWord()                      judul memuat kata keluarga teknologi
 *   SkillTerm, skillBase(), buildSkillTerm()   istilah pencarian per skill
 *   ProfileFit, ProfileFilter, profileDomainTokens(), buildProfileFilter()   saringan dan skor
 *   MAX_PROFILE_QUERIES, PROFILE_QUERY_SKILLS, TITLE_SKILL_PRIORITY, titleSkillPriority(), skillQuery(), buildProfileQueryPlan()   rencana kueri
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana skor kecocokan dihitung?
 *   J: Kata keluarga teknologi di judul +2 (hanya bila profil berbidang teknologi), tiap skill profil di judul +3 atau, bila
 *      tidak di judul, di deskripsi/skill lowongan +1, tiap kata jabatan khas profil di judul +2. Lowongan lolos bila skor > 0.
 *   T: Mengapa "developer" tidak dikirim sebagai kueri sendirian?
 *   J: Portal mencocokkan secara longgar ("development") dan membawa ratusan lowongan semua bidang. Kata umum itu masuk
 *      GENERIC_ROLE_WORDS dan tidak pernah menjadi penanda bidang.
 *   T: Apa yang terjadi bila profil tidak punya penanda bidang apa pun?
 *   J: `active` bernilai false dan fit selalu mengembalikan pass: true. Tidak ada dasar menilai, jadi tidak ada lowongan dibuang.
 *   T: Mengapa skill seperti Excel atau API hanya dihitung di judul?
 *   J: WEAK_BODY_SKILLS: kata itu muncul di deskripsi banyak lowongan non-teknologi, jadi kalau dihitung di deskripsi akan meloloskan terlalu banyak.
 */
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
// Dari mcp/shared/utils.ts: normalizeText (huruf kecil, tanpa aksen, karakter aneh jadi spasi), keywordTokens (memecah kata kunci jadi token
// unik), matchesTitleKeywords (apakah judul cocok dengan kata kunci; mode 'relevance' = satu token cukup).
import { keywordTokens, matchesTitleKeywords, normalizeText } from '../mcp/shared/utils.js'
// isSearchableSkill(nama) = apakah skill itu nama teknologi/perkakas yang lazim di lowongan (profile-search-terms.ts).
import { isSearchableSkill } from './profile-search-terms.js'

/** Jabatan dan skill profil yang dipakai menyusun kueri dan saringan. `skills` berurutan menurut prioritas dan sudah dibersihkan. */
export interface ProfileSearchTerms {
  title: string
  skills: string[]
}

/** Kata jabatan yang ada di judul lowongan semua bidang. Tidak pernah menjadi penanda bidang. */
// ReadonlySet<string> = himpunan tak berubah. Kata jabatan yang ada di judul lowongan SEMUA bidang. Dipakai profileDomainTokens untuk
// membuang kata umum sehingga yang tersisa hanya kata yang membedakan bidang ("web" pada "Web 3 Developer").
const GENERIC_ROLE_WORDS: ReadonlySet<string> = new Set([
  'developer', 'developers', 'engineer', 'engineers', 'staff', 'staf', 'intern', 'interns', 'internship', 'magang', 'specialist', 'spesialis',
  'analyst', 'analis', 'officer', 'executive', 'manager', 'manajer', 'assistant', 'asisten', 'associate', 'coordinator', 'koordinator',
  'administrator', 'consultant', 'konsultan', 'supervisor', 'lead', 'head', 'senior', 'junior', 'trainee', 'fresh', 'fresher', 'graduate',
  'entry', 'level', 'representative', 'agent', 'operator', 'technician', 'teknisi', 'designer', 'desainer', 'researcher', 'architect',
  'advisor', 'director', 'leader', 'remote', 'contract', 'freelance', 'part', 'time', 'full', 'jr', 'sr', 'mid', 'pro', 'ii', 'iii', 'and',
])

/** Kata judul pekerjaan teknologi yang berdiri sendiri. */
// Kata judul pekerjaan teknologi yang berdiri sendiri (software, frontend, devops, qa, ai, blockchain, ...). Dipakai hasTechTitleWord.
const TECH_ROLE_WORDS: ReadonlySet<string> = new Set([
  'software', 'web', 'web3', 'frontend', 'backend', 'fullstack', 'android', 'ios', 'devops', 'devsecops', 'sre', 'qa', 'sdet', 'programmer', 'coder',
  'ai', 'ml', 'llm', 'nlp', 'cybersecurity', 'infosec', 'blockchain', 'embedded', 'firmware', 'iot', 'database', 'dba', 'sysadmin', 'it', 'wordpress',
])

/** Bahasa pemrograman dan kerangka kerja yang lazim jadi nama jabatan ("Golang Developer", "PHP Developer", "React Engineer"). */
// Bahasa pemrograman dan kerangka kerja yang sering menjadi nama jabatan ("Golang Developer"). Dipakai hasTechTitleWord dan TECH_SKILL_WORDS.
const TECH_LANGUAGE_WORDS: ReadonlySet<string> = new Set([
  'golang', 'php', 'java', 'javascript', 'typescript', 'python', 'ruby', 'rails', 'kotlin', 'swift', 'rust', 'dotnet', 'nodejs', 'react', 'angular',
  'vue', 'nextjs', 'laravel', 'django', 'flask', 'flutter', 'dart', 'c#', 'c++', 'solidity', 'sql',
])

// Tiga himpunan kata pendamping untuk kata ambigu di hasTechTitleWord: "mobile" dan "cloud" butuh kata developer (DEV_WORDS); "data" butuh
// kata pendamping data (DATA_PARTNER_WORDS) dan tidak boleh disertai kata NOT_DATA_WORDS ("Data Entry"); "security" butuh pendamping
// SECURITY_PARTNER_WORDS sehingga "Security Guard" tidak lolos.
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
// Kata yang menandai skill teknologi: gabungan TECH_LANGUAGE_WORDS (lewat spread `...`) dan perkakas lain. Dipakai untuk mengenali profil
// teknologi dan memilih skill yang boleh dicocokkan di deskripsi lowongan.
const TECH_SKILL_WORDS: ReadonlySet<string> = new Set([
  ...TECH_LANGUAGE_WORDS, 'mysql', 'postgresql', 'postgres', 'mongodb', 'redis', 'svelte', 'nuxtjs', 'express', 'nestjs', 'spring', 'fastapi', 'html', 'html5',
  'css', 'css3', 'tailwind', 'docker', 'kubernetes', 'aws', 'azure', 'gcp', 'linux', 'terraform', 'supabase', 'firebase', 'graphql', 'playwright',
  'selenium', 'cypress', 'jest', 'junit', 'appium', 'postman', 'pytorch', 'tensorflow', 'pandas', 'numpy', 'xgboost', 'scikit-learn', 'langchain',
  'openai', 'llm', 'nlp', 'web3', 'blockchain', 'ethereum', 'mcp', 'git', 'github', 'api', 'hacking', 'pentest', 'cybersecurity', 'devops',
  'machine', 'oracle', 'laravel', 'prisma', 'webhooks',
])

/** Skill yang ada di deskripsi banyak lowongan non-teknologi: hanya dihitung bila muncul di JUDUL. */
// Skill yang umum di deskripsi lowongan non-teknologi (excel, api, git, seo, canva, ...): hanya dihitung bila muncul di JUDUL.
const WEAK_BODY_SKILLS: ReadonlySet<string> = new Set([
  'excel', 'microsoft excel', 'api', 'rest api', 'git', 'github', 'testing', 'ui', 'ux', 'ui design', 'ux design', 'seo', 'sem', 'social media',
  'canva', 'capcut', 'html', 'html5', 'css', 'css3', 'webhooks', 'mcp', 'machine',
])

/** Penyamaan penulisan yang lazim di judul dan skill: front-end, full stack, Web 3, Java Script, Node.js, React.js, .NET. */
// Menyamakan variasi penulisan sebelum dicocokkan. normalizeText dulu (huruf kecil dst.), lalu rangkaian `replace` berurutan:
//   `\bfront[\s-]end\b` -> frontend (juga "front end", "front-end"); backend dan fullstack serupa; "quality assurance" -> qa;
//   `\bweb[\s-]?3(?:\.0)?\b` -> web3 ("Web 3", "web-3", "web3.0"); "java script"/"type script" disatukan;
//   `\b(react|vue|angular)[\s.-]?js\b` -> $1 ("React.js" jadi "react"; `$1` = isi kelompok pertama);
//   `\b(node|next|nuxt|nest)[\s.-]?js\b` -> $1js ("Node.js" jadi "nodejs"); `asp.net` atau ".net" yang tidak menempel huruf/angka
//   (lookbehind negatif `(?<![a-z0-9])`) -> dotnet; "go lang" -> golang; spasi berulang jadi satu.
// Flag `g` = ganti semua kemunculan. Kalau dihapus: "Front-End Developer" dan skill "frontend" tidak akan dianggap sama.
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
// Memecah teks (sesudah canonicalText) menjadi kata pada spasi, titik, garis miring, dan tanda hubung (`/[\s./-]+/`); `filter(Boolean)` membuang
// string kosong. "c#" dan "c++" tetap utuh karena "#" dan "+" bukan pemisah.
function wordsOf(raw: unknown): string[] {
  return canonicalText(raw).split(/[\s./-]+/).filter(Boolean)
}

/** Teks berbentuk " kata kata kata " supaya frasa bisa dicari sebagai kata utuh dengan includes. */
// Membungkus kata dengan spasi di kedua ujung (" kata1 kata2 ") supaya `text.includes(" frasa ")` hanya cocok pada kata utuh, bukan bagian kata.
function padded(words: readonly string[]): string {
  return ` ${words.join(' ')} `
}

// Aturan hasTechTitleWord: true bila (a) salah satu kata judul ada di TECH_ROLE_WORDS atau TECH_LANGUAGE_WORDS; (b) judul memuat frasa
// "machine learning", "deep learning", "artificial intelligence", "smart contract", "cyber security", "information security";
// (c) "mobile" + kata developer; (d) "cloud" + kata developer/administrator/consultant; (e) "data" + pendamping data tanpa kata
// NOT_DATA_WORDS; (f) "security" + pendamping keamanan. Selain itu false. `has` = fungsi lokal: apakah salah satu kata ada di himpunan.
// Kalau diubah: melonggarkan (d)-(f) membuat "Data Entry" atau "Security Guard" lolos sebagai pekerjaan teknologi.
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

// Istilah pencarian untuk satu skill: name (asli), titlePhrases (frasa dicari di judul), bodyPhrases (frasa dicari di deskripsi; kosong bila
// skill terlalu umum), tech (apakah skill teknologi).
interface SkillTerm {
  name: string
  /** Frasa (sudah disamakan penulisannya) yang dicari di judul. */
  titlePhrases: string[]
  /** Frasa yang dicari di deskripsi dan daftar skill lowongan; kosong bila skill ini terlalu umum untuk dicocokkan di sana. */
  bodyPhrases: string[]
  tech: boolean
}

/** Nama skill tanpa nomor versi ("React 19" -> "react", "TimesFM 2.5" -> "timesfm"); "Go" menjadi "golang" karena "go" kata biasa. */
// Nama skill dasar: canonicalText, lalu buang nomor versi di akhir dengan regex `\s+v?\d+(?:\.\d+)*$` (spasi, "v" opsional, angka, bagian
// desimal opsional). "React 19" -> "react", "TimesFM 2.5" -> "timesfm". "go" diganti "golang" karena "go" kata biasa dalam bahasa Inggris.
function skillBase(name: string): string {
  const base = canonicalText(name).replace(/\s+v?\d+(?:\.\d+)*$/, '').trim()
  return base === 'go' ? 'golang' : base
}

/**
 * Membuat SkillTerm dari satu nama skill. Nilai kembali: SkillTerm, atau null bila nama dasar kurang dari 2 karakter.
 * Langkah: (1) base = skillBase; (2) words = kata-kata base; techWords = kata >= 3 huruf yang ada di TECH_SKILL_WORDS dan bukan WEAK_BODY_SKILLS;
 * (3) tech = ada kata teknologi; (4) frasa = base + techWords (dibuat unik lewat `new Set`); (5) bodyOk = bukan skill lemah DAN (teknologi atau
 * skill yang bisa dicari); (6) bodyPhrases hanya bila bodyOk, tanpa frasa lemah.
 */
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

// Hasil penilaian satu lowongan: pass (lolos), score (makin besar makin cocok; skill di judul 3, skill di deskripsi 1, kata teknologi di judul 2, kata jabatan di judul 2).
export interface ProfileFit {
  pass: boolean
  /** Makin besar makin cocok: skill di judul 3, skill di deskripsi 1, kata keluarga teknologi di judul 2, kata jabatan profil di judul 2. */
  score: number
}

// Objek saringan: active (false bila profil tanpa penanda bidang sehingga tidak ada yang disaring), tech (profil berbidang teknologi),
// domainTokens (kata jabatan khas), fit(lowongan) (fungsi penilai).
export interface ProfileFilter {
  /** False bila profil tidak punya penanda bidang: tidak ada dasar menilai, jadi tidak ada lowongan yang dibuang. */
  active: boolean
  tech: boolean
  /** Kata jabatan profil yang bukan kata umum ("web" pada "Web 3 Developer"). */
  domainTokens: string[]
  fit(job: { title?: string; description?: string; skills?: string[] }): ProfileFit
}

/** Token jabatan yang membedakan bidang: bukan kata umum, bukan angka. */
// keywordTokens memecah jabatan menjadi token unik; `filter` membuang kata umum (GENERIC_ROLE_WORDS) dan token yang hanya angka (`/^\d+$/`).
export function profileDomainTokens(title: string): string[] {
  return keywordTokens(title).filter((t) => !GENERIC_ROLE_WORDS.has(t) && !/^\d+$/.test(t))
}

// Langkah buildProfileFilter: (1) ubah tiap skill jadi SkillTerm (`filter((t): t is SkillTerm => t !== null)` = type guard membuang null);
// (2) domainTokens dari jabatan; (3) topTech = berapa dari 3 skill teratas yang teknologi; (4) tech = judul jabatan teknologi ATAU >= 2 dari 3
// skill teratas teknologi ATAU (jabatan tanpa kata bidang tetapi ada skill teknologi); (5) active = tech atau ada kata bidang atau ada skill;
// (6) fit(lowongan): tanpa judul dan deskripsi atau saringan tidak aktif -> lolos dengan skor 0; selain itu hitung skor (+2 kata teknologi di judul,
// +3/+1 per skill, +2 per kata jabatan) dan lolos bila skor > 0.
// Kalau diubah: bila `active` selalu true tanpa penanda, profil kosong akan menolak semua lowongan.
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
    // Teks yang dicari: judul, serta gabungan deskripsi dan daftar skill lowongan. `[...].filter(Boolean).join(' ')` membuang nilai kosong sebelum digabung.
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
// (Konstanta) Batas jumlah kueri per halaman per portal untuk satu pencarian turunan profil: satu permintaan HTTP per kueri, jadi dibatasi agar tidak membebani portal.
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
// Urutan prioritas skill sebagai kueri judul (paling sering muncul di judul lowongan portal Indonesia lebih dulu). Dipakai titleSkillPriority.
// Alasan urutan dari komentar lama: hasil uji langsung 4 Des 2026 (java 3, golang 2, php 1, react 1; javascript, python, typescript, llm 0).
const TITLE_SKILL_PRIORITY: readonly string[] = [
  'java', 'php', 'golang', 'python', 'react', 'laravel', 'nodejs', 'dotnet', 'flutter', 'kotlin', 'swift', 'angular', 'vue', 'nextjs', 'django',
  'ruby', 'rust', 'c#', 'solidity', 'javascript', 'typescript', 'sql',
]

/** Urutan skill sebagai kueri judul: makin kecil makin sering muncul di judul lowongan; skill di luar daftar mendapat nilai terbesar. */
// Langkah: ambil kata-kata skill dasar; cari indeks tiap kata di TITLE_SKILL_PRIORITY (`indexOf`, -1 bila tidak ada) dan buang yang -1;
// hasil = indeks terkecil (`Math.min(...hit)` = spread array jadi argumen), atau panjang daftar bila tidak ada yang cocok (nilai terbesar).
export function titleSkillPriority(name: string): number {
  const words = skillBase(name).split(/\s+/)
  const hit = words.map((w) => TITLE_SKILL_PRIORITY.indexOf(w)).filter((i) => i >= 0)
  return hit.length > 0 ? Math.min(...hit) : TITLE_SKILL_PRIORITY.length
}

/** Kueri portal untuk satu skill: "React 19" dicari "react", "LLM pipelines" dicari "llm" (kata teknologinya), skill lain apa adanya tanpa versi. */
// Kueri portal untuk satu skill. Contoh: "React 19" -> "react"; "LLM pipelines" -> "llm" (bila skill berspasi dan ada satu kata teknologi
// tunggal di titlePhrases, pakai kata itu); skill lain apa adanya tanpa versi. SkillTerm null -> ''.
function skillQuery(name: string): string {
  const term = buildSkillTerm(name)
  if (!term) return ''
  const base = skillBase(name)
  const single = term.titlePhrases.find((p) => p !== base && !p.includes(' '))
  return base.includes(' ') && single ? single : base
}

// Langkah buildProfileQueryPlan: (1) kueri 1 = jabatan profil apa adanya; (2) "Software Engineer" bila profil teknologi dan jabatan memuat
// developer/engineer/programmer; (3) kata bidang tunggal (mis. "web") bila jabatan >= 2 kata dan hanya satu kata bidang yang bukan "software";
// (4) tiap skill teratas (PROFILE_QUERY_SKILLS = 4) sebagai kueri sendiri. Fungsi lokal `add` merapikan spasi, membuang kosong dan duplikat
// (kunci huruf kecil di Set `seen`). Hasil dipotong `max` (minimal 1) lewat `slice(0, Math.max(1, max))`.
// Kalau diubah: mengirim "developer" sendirian membuat portal mengembalikan ratusan lowongan semua bidang.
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
