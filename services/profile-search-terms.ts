/**
 * Pembersihan skill profil menjadi kata kunci pencarian (UAT-003, REQ-010). Murni, tanpa akses basis data.
 *
 * Skill hasil impor CV sering berhias atau terpotong ("SQL Dasar", "Python (Dasar)", "Microsoft Excel (Chart", "Pivot Table)",
 * "dan CapCut") dan memuat kemampuan umum ("Public speaking", "team work") yang tidak membedakan satu lowongan dari lowongan
 * lain. Satu kata umum seperti "team", "flow", atau "layout" cukup untuk meloloskan ribuan lowongan, jadi hanya nama skill yang
 * bisa dicari yang dipakai sebagai kata kunci.
 */

/** Kemampuan umum dan bahasa: tidak membantu mencari lowongan. Dicocokkan pada seluruh nama skill yang sudah dibersihkan. */
const GENERIC_SKILL_RE =
  /^(?:public speaking|team ?work|kerja ?sama(?: tim)?|komunikasi|communication(?: skills?)?|leadership|kepemimpinan(?:\b.*)?|problem solving|critical thinking|time management|manajemen waktu|microsoft office|ms office|office|google workspace|adaptab\w*|kreatif\w*|creativity|detail[- ]oriented|fast learner|portofolio|portfolio|analytical thinking|kemampuan analitis|berpikir kritis|teliti|disiplin|bertanggung jawab|jujur|inisiatif|kolaborasi|collaboration|presentation|presentasi|negosiasi|negotiation)$/i

/** Skill bahasa (Indonesian, English, Mandarin, ...) bukan kata kunci lowongan: "Indonesian" mencocokkan nama perusahaan. */
const LANGUAGE_SKILL_RE =
  /^(?:bahasa\s+)?(?:indonesia|indonesian|english|inggris|mandarin|chinese|cina|japanese|jepang|korean|korea|arabic|arab|german|jerman|french|perancis|prancis|spanish|spanyol|javanese|jawa|sundanese|sunda|dutch|belanda|thai|vietnamese|malay|melayu|hindi|tagalog)(?:\s+(?:language|native|fluent))?$/i

const LEVEL_SUFFIX_RE = /\s+(?:dasar|dasar-dasar|basic|beginner|pemula|intermediate|menengah|advanced|mahir|lanjut|lanjutan|expert|ahli)$/i

/** Nama teknologi dan perkakas yang lazim muncul di judul atau persyaratan lowongan (huruf kecil). Dasar untuk memilih skill yang bisa dicari. */
const SEARCHABLE_SKILLS: ReadonlySet<string> = new Set([
  'python', 'java', 'javascript', 'typescript', 'sql', 'mysql', 'postgresql', 'postgres', 'mongodb', 'redis', 'react', 'reactjs', 'vue', 'angular', 'svelte',
  'node.js', 'nodejs', 'next.js', 'nextjs', 'express', 'php', 'laravel', 'golang', 'go', 'kotlin', 'swift', 'flutter', 'dart', 'c#', 'c++', 'rust', 'ruby', 'rails',
  'html', 'html5', 'css', 'css3', 'tailwind', 'sass', 'figma', 'sketch', 'canva', 'photoshop', 'illustrator', 'premiere', 'capcut', 'after effects',
  'docker', 'kubernetes', 'aws', 'azure', 'gcp', 'linux', 'git', 'github', 'terraform', 'ci/cd', 'supabase', 'firebase', 'graphql', 'rest api', 'api',
  'excel', 'microsoft excel', 'tableau', 'power bi', 'powerbi', 'looker', 'pandas', 'numpy', 'pytorch', 'tensorflow', 'scikit-learn', 'nlp', 'llm',
  'machine learning', 'deep learning', 'data analysis', 'data analytics', 'data science', 'statistics', 'etl', 'spark', 'airflow', 'bigquery',
  'ui/ux', 'ux', 'ui', 'ui design', 'ux design', 'seo', 'sem', 'google analytics', 'wordpress', 'shopify', 'odoo', 'sap', 'accurate', 'zahir',
  'jira', 'scrum', 'agile', 'selenium', 'playwright', 'cypress', 'postman', 'jest', 'junit', 'appium', 'testing', 'qa', 'cybersecurity', 'penetration testing', 'ethical hacking',
  'accounting', 'akuntansi', 'taxation', 'perpajakan', 'bookkeeping', 'digital marketing', 'content writing', 'copywriting', 'social media',
])

/** Nama skill yang siap dipakai sebagai kata kunci, atau '' bila skill itu tidak layak (umum, bahasa, atau terlalu panjang). */
export function searchableSkillName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let name = raw.replace(/\s+/g, ' ').trim()
  // Potongan hasil pemisahan koma: "dan CapCut", "& Excel".
  name = name.replace(/^(?:dan|and|serta|&)\s+/i, '')
  // Keterangan dalam kurung ("Python (Dasar)"), kurung terpotong ("Microsoft Excel (Chart"), dan penutup yatim ("Pivot Table)").
  name = name.replace(/\s*\([^)]*\)/g, '').replace(/\s*\([^)]*$/, '').replace(/[()]/g, '')
  name = name.replace(LEVEL_SUFFIX_RE, '').replace(/[\s,;:.&-]+$/, '').trim()
  if (name.length < 1 || name.length > 28) return ''
  if (name.split(' ').length > 2) return ''
  if (GENERIC_SKILL_RE.test(name) || LANGUAGE_SKILL_RE.test(name)) return ''
  return name
}

/** Skill dikenali sebagai nama teknologi atau perkakas yang bisa dicari (lihat SEARCHABLE_SKILLS). */
export function isSearchableSkill(name: string): boolean {
  const n = name.toLowerCase()
  return SEARCHABLE_SKILLS.has(n) || n.split(' ').some((w) => w.length > 2 && SEARCHABLE_SKILLS.has(w))
}
