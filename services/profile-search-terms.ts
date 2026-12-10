/*
 * =====================================================================================================
 * services/profile-search-terms.ts  |  PEMBERSIH SKILL MENJADI KATA KUNCI PENCARIAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Skill hasil impor CV sering kotor (terpotong, berhias tanda kurung, atau kata umum seperti "Public speaking").
 *   File ini membersihkan satu nama skill dan menentukan apakah nama itu layak dipakai sebagai kata kunci pencarian
 *   lowongan. Seluruh fungsinya murni: tanpa database, tanpa jaringan.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/automation.service.ts (menyusun kata kunci dari profil) dan services/profile-relevance.ts.
 *   Rute pemicunya: POST /api/automation/search (api/routes/automation.ts), yang memanggil
 *   automationService.searchJobs bila pengguna menekan "Cari lowongan baru" tanpa mengetik kata kunci.
 *   Tes: mcp/__tests__/search-relevance-g6.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip helper statis / Str macro untuk normalisasi teks, yang dipanggil dari Service lain.
 *
 * DAFTAR ISI
 *   GENERIC_SKILL_RE      kemampuan umum yang tidak membedakan lowongan
 *   LANGUAGE_SKILL_RE     nama bahasa (Indonesian, English, ...)
 *   LEVEL_SUFFIX_RE       akhiran tingkat ("Dasar", "Advanced", ...)
 *   SEARCHABLE_SKILLS     daftar teknologi/perkakas yang lazim di lowongan
 *   searchableSkillName() membersihkan skill; '' bila tidak layak
 *   isSearchableSkill()   apakah skill termasuk teknologi/perkakas yang dikenal
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa "Public speaking" atau "English" tidak dipakai sebagai kata kunci?
 *   J: Kata sangat umum meloloskan ribuan lowongan yang tidak relevan ("Indonesian" malah cocok dengan nama
 *      perusahaan). Hanya skill yang bisa dicari yang berguna.
 *   T: Apa yang terjadi pada "Python (Dasar)"?
 *   J: Kurung dan isinya dibuang, jadi "Python" yang dipakai. Akhiran tingkat tanpa kurung ("SQL Dasar") dibuang
 *      oleh LEVEL_SUFFIX_RE.
 *   T: Mengapa nama skill lebih dari dua kata ditolak?
 *   J: Skill berisi banyak kata biasanya kalimat atau potongan deskripsi, bukan nama perkakas. Batas dua kata dan
 *      28 karakter menyaringnya.
 */
/**
 * Pembersihan skill profil menjadi kata kunci pencarian (UAT-003, REQ-010). Murni, tanpa akses basis data.
 *
 * Skill hasil impor CV sering berhias atau terpotong ("SQL Dasar", "Python (Dasar)", "Microsoft Excel (Chart", "Pivot Table)",
 * "dan CapCut") dan memuat kemampuan umum ("Public speaking", "team work") yang tidak membedakan satu lowongan dari lowongan
 * lain. Satu kata umum seperti "team", "flow", atau "layout" cukup untuk meloloskan ribuan lowongan, jadi hanya nama skill yang
 * bisa dicari yang dipakai sebagai kata kunci.
 */

/** Kemampuan umum dan bahasa: tidak membantu mencari lowongan. Dicocokkan pada seluruh nama skill yang sudah dibersihkan. */
// Regex kemampuan umum. `^...$` = harus cocok dengan SELURUH nama skill. `(?:...)` = kelompok tanpa menangkap, `|` = atau.
// Contoh sub-pola: `team ?work` = "team work" atau "teamwork" (spasi opsional lewat `?`); `kerja ?sama(?: tim)?` = "kerjasama"
// atau "kerja sama tim"; `adaptab\w*` = "adaptable", "adaptability" (`\w*` = nol atau lebih huruf/angka);
// `kepemimpinan(?:\b.*)?` = "kepemimpinan" diikuti apa saja; `detail[- ]oriented` = tanda hubung atau spasi.
// Flag `i` = tidak peka huruf besar-kecil.
const GENERIC_SKILL_RE =
  /^(?:public speaking|team ?work|kerja ?sama(?: tim)?|komunikasi|communication(?: skills?)?|leadership|kepemimpinan(?:\b.*)?|problem solving|critical thinking|time management|manajemen waktu|microsoft office|ms office|office|google workspace|adaptab\w*|kreatif\w*|creativity|detail[- ]oriented|fast learner|portofolio|portfolio|analytical thinking|kemampuan analitis|berpikir kritis|teliti|disiplin|bertanggung jawab|jujur|inisiatif|kolaborasi|collaboration|presentation|presentasi|negosiasi|negotiation)$/i  // daftar kemampuan umum (kerja sama tim, komunikasi, kepemimpinan, dan sejenisnya)

/** Skill bahasa (Indonesian, English, Mandarin, ...) bukan kata kunci lowongan: "Indonesian" mencocokkan nama perusahaan. */
// Regex nama bahasa: awalan "bahasa " opsional (`(?:bahasa\s+)?`), lalu salah satu nama bahasa, lalu akhiran opsional
// "language/native/fluent" (`(?:\s+(?:language|native|fluent))?`). Mencocokkan "Bahasa Inggris", "English native", "Mandarin".
const LANGUAGE_SKILL_RE =
  /^(?:bahasa\s+)?(?:indonesia|indonesian|english|inggris|mandarin|chinese|cina|japanese|jepang|korean|korea|arabic|arab|german|jerman|french|perancis|prancis|spanish|spanyol|javanese|jawa|sundanese|sunda|dutch|belanda|thai|vietnamese|malay|melayu|hindi|tagalog)(?:\s+(?:language|native|fluent))?$/i  // daftar nama bahasa

// Regex akhiran tingkat penguasaan di AKHIR nama (`$`): "dasar", "basic", "mahir", "advanced", "expert", dst.
// `\s+` mewajibkan ada spasi sebelum kata tingkat, jadi kata seperti "Basic" yang berdiri sendiri tidak ikut terbuang.
const LEVEL_SUFFIX_RE = /\s+(?:dasar|dasar-dasar|basic|beginner|pemula|intermediate|menengah|advanced|mahir|lanjut|lanjutan|expert|ahli)$/i

/** Nama teknologi dan perkakas yang lazim muncul di judul atau persyaratan lowongan (huruf kecil). Dasar untuk memilih skill yang bisa dicari. */
// ReadonlySet<string> = himpunan tak berubah (tidak ada .add) berisi nama teknologi dalam huruf kecil. `new Set([...])`
// membuat himpunan dari array. Dicari dengan `.has(nama)` yang jauh lebih cepat dari mencari di array.
const SEARCHABLE_SKILLS: ReadonlySet<string> = new Set([
  'python', 'java', 'javascript', 'typescript', 'sql', 'mysql', 'postgresql', 'postgres', 'mongodb', 'redis', 'react', 'reactjs', 'vue', 'angular', 'svelte',  // bahasa pemrograman dan basis data
  'node.js', 'nodejs', 'next.js', 'nextjs', 'express', 'php', 'laravel', 'golang', 'go', 'kotlin', 'swift', 'flutter', 'dart', 'c#', 'c++', 'rust', 'ruby', 'rails',  // kerangka kerja web dan bahasa pemrograman
  'html', 'html5', 'css', 'css3', 'tailwind', 'sass', 'figma', 'sketch', 'canva', 'photoshop', 'illustrator', 'premiere', 'capcut', 'after effects',  // antarmuka web dan perangkat desain
  'docker', 'kubernetes', 'aws', 'azure', 'gcp', 'linux', 'git', 'github', 'terraform', 'ci/cd', 'supabase', 'firebase', 'graphql', 'rest api', 'api',  // infrastruktur, cloud, dan perkakas pengembangan
  'excel', 'microsoft excel', 'tableau', 'power bi', 'powerbi', 'looker', 'pandas', 'numpy', 'pytorch', 'tensorflow', 'scikit-learn', 'nlp', 'llm',  // analisis data dan machine learning
  'machine learning', 'deep learning', 'data analysis', 'data analytics', 'data science', 'statistics', 'etl', 'spark', 'airflow', 'bigquery',  // sains data dan rekayasa data
  'ui/ux', 'ux', 'ui', 'ui design', 'ux design', 'seo', 'sem', 'google analytics', 'wordpress', 'shopify', 'odoo', 'sap', 'accurate', 'zahir',  // desain, pemasaran digital, dan perangkat lunak bisnis
  'jira', 'scrum', 'agile', 'selenium', 'playwright', 'cypress', 'postman', 'jest', 'junit', 'appium', 'testing', 'qa', 'cybersecurity', 'penetration testing', 'ethical hacking',  // manajemen proyek, pengujian, dan keamanan siber
  'accounting', 'akuntansi', 'taxation', 'perpajakan', 'bookkeeping', 'digital marketing', 'content writing', 'copywriting', 'social media',  // akuntansi, pajak, dan pemasaran konten
])

/**
 * Membersihkan satu nama skill mentah menjadi kata kunci pencarian.
 *
 * Parameter: raw = nilai skill apa adanya (bertipe `unknown` karena datang dari data CV). Nilai kembali: nama bersih,
 * atau '' bila skill tidak layak dipakai.
 * Langkah kerja:
 *   1. Bukan string -> ''. Spasi berulang dirapatkan jadi satu (`\s+` -> ' ') lalu di-trim.
 *   2. Buang awalan potongan koma: "dan CapCut" -> "CapCut", "& Excel" -> "Excel" (regex `^(?:dan|and|serta|&)\s+`).
 *   3. Buang keterangan dalam kurung `\s*\([^)]*\)`; buang kurung terpotong `\s*\([^)]*$` (kurung buka tanpa
 *      penutup sampai akhir teks); buang sisa tanda kurung yatim `[()]`. Contoh: "Python (Dasar)" -> "Python",
 *      "Microsoft Excel (Chart" -> "Microsoft Excel", "Pivot Table)" -> "Pivot Table".
 *   4. Buang akhiran tingkat (LEVEL_SUFFIX_RE) dan tanda baca di ujung (`[\s,;:.&-]+$`), lalu trim.
 *   5. Tolak (kembalikan '') bila panjang < 1 atau > 28 karakter, atau lebih dari dua kata.
 *   6. Tolak bila cocok GENERIC_SKILL_RE atau LANGUAGE_SKILL_RE. Selain itu kembalikan nama bersih.
 * Efek samping: tidak ada.
 * Kalau diubah: menaikkan batas 28 karakter atau 2 kata meloloskan frasa panjang yang jadi kata kunci buruk;
 * menghapus langkah 3 membuat skill terpotong seperti "Microsoft Excel (Chart" lolos dan pencarian gagal.
 */
/** Nama skill yang siap dipakai sebagai kata kunci, atau '' bila skill itu tidak layak (umum, bahasa, atau terlalu panjang). */
export function searchableSkillName(raw: unknown): string {
  // Bukan teks: kosong.
  if (typeof raw !== 'string') return ''
  // Rapatkan spasi beruntun lalu buang spasi pinggir.
  let name = raw.replace(/\s+/g, ' ').trim()
  // Potongan hasil pemisahan koma: "dan CapCut", "& Excel".
  name = name.replace(/^(?:dan|and|serta|&)\s+/i, '')
  // Keterangan dalam kurung ("Python (Dasar)"), kurung terpotong ("Microsoft Excel (Chart"), dan penutup yatim ("Pivot Table)").
  name = name.replace(/\s*\([^)]*\)/g, '').replace(/\s*\([^)]*$/, '').replace(/[()]/g, '')
  // Buang akhiran tingkat penguasaan ("dasar", "advanced", dan sejenisnya) lalu tanda baca di ujung.
  name = name.replace(LEVEL_SUFFIX_RE, '').replace(/[\s,;:.&-]+$/, '').trim()
  // Kosong atau lebih dari 28 karakter: bukan nama teknologi, tolak.
  if (name.length < 1 || name.length > 28) return ''
  // Lebih dari dua kata: terlalu panjang untuk kata kunci, tolak.
  if (name.split(' ').length > 2) return ''
  // Kemampuan umum atau nama bahasa: tidak membantu pencarian, tolak.
  if (GENERIC_SKILL_RE.test(name) || LANGUAGE_SKILL_RE.test(name)) return ''
  // Nama skill yang layak dipakai sebagai kata kunci.
  return name
}

/** Skill dikenali sebagai nama teknologi atau perkakas yang bisa dicari (lihat SEARCHABLE_SKILLS). */
export function isSearchableSkill(name: string): boolean {
  // Langkah: ubah ke huruf kecil; true bila SELURUH nama ada di SEARCHABLE_SKILLS, atau bila salah satu kata di dalamnya
  // (lebih dari 2 huruf agar "ui"/"go" tidak asal cocok pada kata lain) ada di himpunan itu. `.some(...)` = true
  // bila minimal satu elemen memenuhi syarat. Contoh: "react native" true karena kata "react" dikenal.
  const n = name.toLowerCase()
  // Cocok bila seluruh nama ada di himpunan, atau salah satu kata tunggal (lebih dari dua huruf) ada di himpunan.
  return SEARCHABLE_SKILLS.has(n) || n.split(' ').some((w) => w.length > 2 && SEARCHABLE_SKILLS.has(w))
}
