/**
 * services/essay-grounding.ts: pemeriksa "landasan fakta" untuk jawaban esai atau teks terbuka yang ditulis AI di formulir lamaran.
 *
 * PERAN FILE
 * Saat ekstensi mengisi formulir, pertanyaan teks bebas (misalnya "Ceritakan pengalaman kepemimpinanmu") dijawab AI. AI bisa mengarang: menambah lama pengalaman, ukuran tim, teknologi, gelar, atau nama perusahaan yang tidak ada di profil pengguna.
 * File ini memeriksa jawaban TANPA memanggil model lagi (deterministik): klaim diambil dari jawaban dengan regex, lalu dicocokkan dengan satu teks fakta kandidat (skill, pengalaman, pendidikan, sertifikasi, ringkasan, jawaban tersimpan).
 * Satu klaim tanpa dasar membuat seluruh jawaban DITOLAK dan kolomnya kembali menjadi pertanyaan untuk pengguna. Aturan proyek: jangan mengarang klaim yang tidak didukung profil.
 * Hasil berupa daftar kode alasan (`years:5`, `team_size:10`, `leadership:lead`, `tech:kubernetes`, `name:Google`, `degree:master`, `certification`, `activity:...`) yang dicatat di log agar mudah dijelaskan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil services/extension-planner.ts (`checkEssayGrounding`, saat menyusun rencana isian untuk kolom teks bebas) pada POST /api/extension/plan-form (api/routes/extension.ts). Bila gagal, aksi isian dibuang dan alasannya dicatat.
 * - Memanggil services/claim-guards.ts (`findClaimGuardViolations`, `violationCodes`, tipe `ClaimFacts`: klaim bahasa, IPK, tahun penghargaan) dan services/skill-tokens.ts (`AMBIGUOUS_SKILL_TOKENS`, `hasWholeToken`, `synonymsOf`).
 * - Berkas ini tidak membaca database dan tidak memanggil jaringan: fungsinya murni.
 *
 * ANALOGI LARAVEL
 * Mirip validator kustom (`Rule`) yang menolak input bila tidak lolos beberapa aturan, di mana setiap aturan mengembalikan kode kesalahan. Bedanya, aturannya berupa pencocokan teks (regex), bukan kolom database.
 *
 * DAFTAR ISI
 * - GroundingInput, GroundingResult: bentuk masukan dan hasil.
 * - NUMBER_WORDS, NUMBER_WORD_ALT, COUNT, toCount: pembaca angka (angka biasa dan kata bilangan Inggris/Indonesia).
 * - YEARS_RE, DECADE_RE, extractYearClaims: klaim lama pengalaman.
 * - TEAM_PATTERNS, extractTeamSizeClaims: klaim ukuran tim.
 * - LEADERSHIP_VERBS, LEADERSHIP_NOUNS, ROLE_PREFIX, LEADERSHIP_EXPERIENCE_RE, leadershipGroups: klaim kepemimpinan.
 * - TECH_NAMES, MASTER_RE, DOCTOR_RE, CERT_RE: teknologi, gelar, sertifikasi.
 * - COMMON_CAPITALISED, maskPhrases, capitalisedNames: nama diri berhuruf kapital.
 * - TOOL_USE_QUESTION_RE, USE_FOR_RE, ACTIVITY_STOP, GENERIC_ACTIVITIES, stem, wordsOf, unsupportedActivities: kegiatan pemakaian AI atau alat (UAT-043).
 * - mentioned, checkEssayGrounding: pencocok dan fungsi utama (delapan pemeriksaan).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa pemeriksaan tidak memakai model AI lain? Regex deterministik hasilnya sama setiap kali, gratis, cepat, tidak bisa dibujuk oleh teks di dalam jawaban (prompt injection), dan alasan penolakan bisa dijelaskan lewat kode.
 * 2. Apakah pemeriksaan ini bisa salah menolak? Ya, sengaja konservatif: lebih baik bertanya kepada pengguna daripada mengirim klaim yang tidak terbukti. Contohnya nama diri berhuruf kapital yang tidak ada di fakta.
 * 3. Apa yang terjadi bila jawaban ditolak? Kolom itu tidak diisi AI; kartu persetujuan menanyakannya kepada pengguna (human-in-the-loop), sehingga tidak ada klaim karangan yang terkirim.
 * 4. Kenapa token seperti "go", "r", "react" tidak ada di daftar teknologi? Kata itu juga kata biasa; menandainya sebagai klaim akan menolak jawaban yang wajar. Penyebutannya ditangkap pemeriksaan nama diri.
 */
// Dari claim-guards.ts: `findClaimGuardViolations(teks, fakta)` (mencari klaim bahasa, IPK, dan tahun penghargaan yang tidak cocok), `violationCodes(...)` (mengubahnya menjadi kode alasan), tipe `ClaimFacts` (fakta resmi untuk pemeriksaan itu).
import { findClaimGuardViolations, violationCodes, type ClaimFacts } from './claim-guards.js'
// Dari skill-tokens.ts: `AMBIGUOUS_SKILL_TOKENS` (himpunan token ambigu seperti "go", "r", "react"), `hasWholeToken(teks, token)` (token harus muncul sebagai kata utuh), `synonymsOf(nama)` (daftar padanan penulisan sebuah teknologi).
import { AMBIGUOUS_SKILL_TOKENS, hasWholeToken, synonymsOf } from './skill-tokens.js'

/**
 * Pemeriksaan landasan fakta untuk jawaban esai atau teks terbuka buatan model. Deterministik, tanpa panggilan model:
 * klaim diambil dari jawaban (lama pengalaman, ukuran tim, kepemimpinan, nama teknologi, gelar magister atau doktor,
 * sertifikasi, dan nama diri berhuruf kapital seperti perusahaan) lalu dicocokkan dengan teks fakta kandidat
 * (skill, pengalaman, pendidikan, sertifikasi, ringkasan, jawaban tersimpan). Satu klaim yang tidak punya dasar membuat
 * seluruh jawaban ditolak: kolomnya kembali menjadi pertanyaan untuk pengguna.
 *
 * Aturan proyek: jangan mengarang klaim yang tidak didukung profil.
 *
 * REQ-071 G1 menambah dua pemeriksaan: kegiatan yang disebut untuk pertanyaan "bagaimana kamu memakai AI atau alat" harus
 * ada di fakta (UAT-043), dan klaim kemahiran bahasa, IPK, serta tahun penghargaan dicocokkan lewat `claimFacts`
 * (UAT-060, UAT-025, BL-025; lihat claim-guards.ts).
 */

/**
 * GroundingInput: masukan pemeriksa. `answer` jawaban yang akan diisikan, `factsText` semua teks fakta kandidat, `jobText` (opsional) judul/perusahaan/lokasi lowongan yang boleh disebut tanpa dianggap klaim, `allowedYears` angka lama pengalaman resmi dari profil,
 * `question` label kolom (untuk jawaban angka polos dan pemeriksaan kegiatan), `claimFacts` (opsional) fakta untuk pemeriksaan bahasa, IPK, dan tahun penghargaan; tanpa ini tiga pemeriksaan itu dilewati.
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
  /** Bahasa dengan tingkatnya, IPK, dan tahun penghargaan dari profil (claim-guards.ts). Tanpa ini ketiga pemeriksaan dilewati. */
  claimFacts?: ClaimFacts | null
}

/**
 * GroundingResult: `ok` true bila tidak ada alasan penolakan, `reasons` daftar kode alasan tanpa duplikat.
 */
export interface GroundingResult {
  ok: boolean  // true bila tidak ada alasan penolakan
  /** Kode alasan penolakan, mis. `years:5`, `team_size:10`, `leadership:lead`, `tech:kubernetes`, `name:Google`. */
  reasons: string[]
}

/**
 * NUMBER_WORDS: kamus kata bilangan menjadi angka. Inggris: one sampai twelve, fifteen, twenty, thirty. Indonesia: satu sampai sebelas, serta "dua belas", "lima belas", "dua puluh", "tiga puluh". `Record<string, number>` = kamus kunci teks ke nilai angka.
 */
const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,  // kata bilangan Inggris: satu sampai dua belas
  fifteen: 15, twenty: 20, thirty: 30,  // lima belas, dua puluh, tiga puluh
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10, sebelas: 11,  // kata bilangan Indonesia: satu sampai sebelas
  'dua belas': 12, 'lima belas': 15, 'dua puluh': 20, 'tiga puluh': 30,  // frasa Indonesia dua kata
}
/**
 * NUMBER_WORD_ALT: semua kata bilangan digabung dengan `|` untuk dipakai di dalam regex (alternasi). Diurutkan dari yang TERPANJANG dulu (`b.length - a.length`) supaya "dua belas" cocok sebelum "dua".
 */
const NUMBER_WORD_ALT = Object.keys(NUMBER_WORDS)
  .sort((a, b) => b.length - a.length)  // urutkan dari kata terpanjang (agar "dua belas" tidak terpotong "dua")
  .join('|')  // gabung dengan `|` untuk alternasi regex
/**
 * COUNT: potongan regex (dalam bentuk string) untuk satu jumlah: 1 sampai 3 digit dengan satu desimal opsional (`\d{1,3}(?:[.,]\d)?`), atau salah satu kata bilangan. Tanda kurung penangkap membuat angkanya bisa diambil lewat `m[1]`. Backslash ditulis ganda karena berada di dalam string template.
 */
const COUNT = `(\\d{1,3}(?:[.,]\\d)?|${NUMBER_WORD_ALT})`

/**
 * toCount: mengubah teks jumlah menjadi angka. Parameter `raw`. Nilai kembali: angka atau null. Langkah: `trim` dan huruf kecil; ada di `NUMBER_WORDS` = nilainya; selain itu `Number(...)` dengan koma desimal diganti titik; hasil terbatas (`Number.isFinite`) dikembalikan, kalau tidak null. `t in NUMBER_WORDS` memeriksa apakah kunci ada di kamus.
 */
const toCount = (raw: string): number | null => {
  const t = raw.trim().toLowerCase()  // huruf kecil tanpa spasi tepi
  if (t in NUMBER_WORDS) return NUMBER_WORDS[t]  // kata bilangan: nilainya
  const n = Number(t.replace(',', '.'))  // angka dengan koma desimal diubah menjadi titik
  return Number.isFinite(n) ? n : null  // angka terbatas: nilainya; selain itu null
}

/**
 * YEARS_RE: regex lama pengalaman: batas kata, jumlah (COUNT), spasi opsional, tanda plus opsional ("10+"), tanda hubung opsional, lalu "year(s)", "yr(s)", "tahun", atau "thn". Flag `g` (semua kemunculan) dan `i` (tidak peduli huruf besar/kecil).
 */
const YEARS_RE = new RegExp(`\\b${COUNT}\\s*\\+?\\s*(?:-\\s*)?(?:years?|yrs?|tahun|thn)\\b`, 'gi')
/**
 * DECADE_RE: "satu dekade" dan padanannya ("a decade", "one decade", "more than a decade", "over a decade", "dasawarsa") atau jamak ("decades", "puluhan tahun"). Dihitung sebagai klaim 10 tahun.
 */
const DECADE_RE = /\b(?:a|one|satu|more than a|over a)\s+(?:decade|dekade|dasawarsa)\b|\b(?:decades|puluhan tahun)\b/gi

/**
 * extractYearClaims: mengambil semua klaim lama pengalaman dari teks.
 *
 * Parameter: `text`. Nilai kembali: larik angka (bisa kosong, bisa berulang). Langkah: tiap kecocokan `YEARS_RE` (lewat `matchAll`) diubah ke angka dengan `toCount` dan dimasukkan bila bukan null; bila `DECADE_RE` cocok, ditambah 10.
 */
/** Lama pengalaman yang disebut teks ("5 years", "two years", "10+ yrs", "5 tahun", "a decade"). */
export function extractYearClaims(text: string): number[] {
  const out: number[] = []  // klaim tahun
  for (const m of text.matchAll(YEARS_RE)) {  // tiap kecocokan pola tahun
    const n = toCount(m[1])  // ubah jumlah menjadi angka
    if (n !== null) out.push(n)  // simpan angka yang valid
  }
  // `.test(...)` pada regex berflag `g` mengubah `lastIndex` (regex "mengingat" posisi terakhir). Baris berikutnya mengembalikannya ke 0 supaya panggilan berikutnya tidak melewatkan kecocokan.
  if (DECADE_RE.test(text)) out.push(10)
  DECADE_RE.lastIndex = 0  // reset posisi regex global
  return out  // kembalikan klaim
}

/**
 * TEAM_PATTERNS: empat pola ukuran tim:
 * 1. "team/group/squad/department/tim/divisi" + "of/beranggotakan/dengan" + (kata hampiran seperti "about", "sekitar") + jumlah.
 * 2. Jumlah + "-person/people/member/engineer/developer/staff/orang/anggota/karyawan/employee" + "team/tim" ("10-person team").
 * 3. Kata kerja memimpin ("led", "managed", "mentored", "memimpin", dst.) + "a/an/the" opsional + "team of" opsional + jumlah + orang ("led 8 engineers").
 * 4. Jumlah + "direct reports/team members/people reporting".
 * Semuanya berflag `g` dan `i`.
 */
const TEAM_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b(?:team|group|squad|department|tim|divisi)\\s+(?:of|beranggotakan|dengan)\\s+(?:about |around |approximately |roughly |sekitar )?${COUNT}\\b`, 'gi'),  // pola "team of N" (tim beranggotakan N)
  new RegExp(`\\b${COUNT}[- ](?:person|people|member|engineer|developer|staff|orang|anggota|karyawan|employee)s?\\s+(?:team|tim)\\b`, 'gi'),  // pola "N-person team"
  new RegExp(  // pola kata kerja memimpin diikuti jumlah
    `\\b(?:led|lead|leading|managed|managing|supervised|supervising|oversaw|mentored|directed|memimpin|mengelola|mengawasi|membimbing)\\s+(?:a\\s+|an\\s+|the\\s+)?(?:team\\s+of\\s+)?${COUNT}\\s+(?:people|persons?|members?|engineers?|developers?|staff|reports|orang|anggota|karyawan|employees?|interns?)\\b`,  // pola kata kerja memimpin dan kata benda tim
    'gi'  // flag global dan tidak peduli huruf besar
  ),
  new RegExp(`\\b${COUNT}\\s+(?:direct reports|team members|people reporting)\\b`, 'gi'),  // pola "N direct reports"
]

/**
 * extractTeamSizeClaims: mengumpulkan angka dari semua pola ukuran tim. Nilai kembali: larik angka tanpa duplikat (`[...new Set(out)]`).
 */
/** Ukuran tim yang disebut teks ("team of 10", "10-person team", "led 8 engineers"). */
export function extractTeamSizeClaims(text: string): number[] {
  const out: number[] = []  // hasil angka
  for (const re of TEAM_PATTERNS) {  // tiap pola
    for (const m of text.matchAll(re)) {  // tiap kecocokan
      const n = toCount(m[1])  // ubah jumlah menjadi angka
      if (n !== null) out.push(n)  // simpan angka yang valid
    }
  }
  return [...new Set(out)]  // buang duplikat
}

/**
 * LEADERSHIP_VERBS: pasangan [kelompok, alternasi regex]. Lima kelompok: lead, manage, mentor, found, direct. Contoh kelompok `lead`: "led", "headed", "memimpin", "leading a team". Kata kerja SELALU dihitung sebagai klaim.
 */
/**
 * Kelompok klaim kepemimpinan. Klaim di jawaban harus punya kelompok yang sama di fakta kandidat. Kata kerja ("led",
 * "managed") selalu dihitung; kata benda ("manager", "founder") hanya bila dikaitkan dengan penulis ("I was a manager",
 * "as team lead"), supaya "hiring manager" tidak dianggap klaim.
 */
const LEADERSHIP_VERBS: ReadonlyArray<readonly [string, string]> = [
  ['lead', 'led|headed|memimpin|dipimpin|mengepalai|lead(?:s|ing)?\\s+(?:a|an|the|my|our|teams?|projects?|developers?|engineers?|squads?|initiatives?)'],  // memimpin: led, headed, memimpin, dan sejenisnya
  ['manage', 'managed|managing|supervised|supervising|oversaw|overseeing|mengelola|mengawasi'],  // mengelola: managed, supervised, mengelola
  ['mentor', 'mentored|mentoring|membimbing'],  // membimbing: mentored, membimbing
  ['found', 'founded|co-?founded|mendirikan'],  // mendirikan: founded, mendirikan
  ['direct', 'directed|spearhead(?:ed|ing)?|mengkoordinasi'],  // mengarahkan: directed, spearheaded, mengkoordinasi
]
/**
 * LEADERSHIP_NOUNS: pasangan [kelompok, alternasi] untuk kata benda jabatan ("team lead", "manager", "mentor", "founder", "director", "ketua", "pendiri"). Kata benda hanya dihitung bila didahului `ROLE_PREFIX`, supaya "hiring manager" tidak dianggap klaim.
 */
const LEADERSHIP_NOUNS: ReadonlyArray<readonly [string, string]> = [
  ['lead', 'leader|team lead|tech lead|head of [\\w-]+|ketua|kepala|pemimpin'],  // jabatan pemimpin: team lead, kepala, ketua
  ['manage', 'manager|manajer|supervisor'],  // jabatan manajer
  ['mentor', 'mentor|pembimbing'],  // jabatan mentor
  ['found', 'founder|co-?founder|pendiri'],  // jabatan pendiri
  ['direct', 'director|koordinator'],  // jabatan direktur atau koordinator
]
/**
 * ROLE_PREFIX: regex penunjuk penulis menyebut dirinya memegang peran: "I'm", "I am/was/have been/served as/worked as/acted as", "as", "sebagai", "saya adalah/pernah menjadi/menjabat", lalu "a/an/the" opsional dan paling banyak dua kata sisipan (`{0,2}`, misalnya "as a senior team lead"). Kutip lengkung dan lurus diterima.
 */
/** "I was a ...", "as a ...", "sebagai ...": penulis menyebut dirinya memegang peran itu. */
const ROLE_PREFIX = "(?:\\bi['’]m\\b|\\bi\\s+(?:am|was|have been|served as|worked as|acted as)\\b|\\bas\\b|\\bsebagai\\b|\\bsaya\\s+(?:adalah|pernah menjadi|menjabat))\\s+(?:an?\\s+|the\\s+)?(?:[\\w-]+\\s+){0,2}"  // penanda penulis menyebut dirinya memegang peran
/**
 * LEADERSHIP_EXPERIENCE_RE: klaim pengalaman kepemimpinan umum ("my leadership", "strong leadership", "proven/extensive leadership", "years of leadership", boleh ada paling banyak dua kata sisipan). Dianggap kelompok `lead`.
 */
const LEADERSHIP_EXPERIENCE_RE = /\b(?:my|strong|proven|extensive|years of)\s+(?:[\w-]+\s+){0,2}leadership\b/i

/**
 * leadershipGroups: kelompok kepemimpinan yang tersirat di sebuah teks.
 *
 * Parameter: `text`. Nilai kembali: `Set` nama kelompok. Langkah: tiap kata kerja yang cocok menambah kelompoknya; tiap kata benda yang cocok DENGAN `ROLE_PREFIX` di depannya menambah kelompoknya; `LEADERSHIP_EXPERIENCE_RE` menambah `lead`.
 * Dipakai dua kali: pada fakta kandidat (yang diizinkan) dan pada jawaban (yang diklaim).
 */
function leadershipGroups(text: string): Set<string> {
  const out = new Set<string>()  // kelompok kepemimpinan yang ditemukan
  // Regex dibangun dari string pada saat dipanggil (`new RegExp(...)`), dibungkus batas kata (`\b`) dan grup tanpa penangkapan `(?:...)`; flag `i` tidak peduli huruf besar/kecil. Satu `if` tanpa kurung kurawal di dalam `for` satu baris.
  for (const [group, alt] of LEADERSHIP_VERBS) if (new RegExp(`\\b(?:${alt})\\b`, 'i').test(text)) out.add(group)
  for (const [group, alt] of LEADERSHIP_NOUNS) if (new RegExp(`${ROLE_PREFIX}(?:${alt})\\b`, 'i').test(text)) out.add(group)  // kata benda jabatan setelah penanda peran ("I am a manager")
  if (LEADERSHIP_EXPERIENCE_RE.test(text)) out.add('lead')  // klaim umum "my leadership": kelompok lead
  return out  // kembalikan kelompok
}

/**
 * TECH_NAMES: daftar nama teknologi yang jelas (bahasa pemrograman, kerangka kerja, data/ML, cloud/DevOps, basis data, perkakas) dalam huruf kecil. Dipakai di pemeriksaan nomor 4: bila jawaban menyebut salah satunya tetapi tidak ada di fakta atau teks lowongan, ditolak (`tech:<nama>`).
 * Token ambigu tidak masuk daftar: kata biasa yang mudah salah cocok. Daftar ambigu itu ada di `AMBIGUOUS_SKILL_TOKENS` (skill-tokens.ts).
 */
/** Nama teknologi yang jelas (huruf kecil). Token ambigu ("go", "r", "react", "spring") tidak masuk: ditangkap pemeriksaan nama diri. */
const TECH_NAMES: readonly string[] = [
  'python', 'java', 'javascript', 'typescript', 'golang', 'rust', 'kotlin', 'scala', 'ruby', 'php', 'perl', 'haskell', 'elixir', 'erlang', 'clojure',  // bahasa pemrograman
  'matlab', 'objective-c', 'c++', 'c#', 'f#', 'bash', 'powershell', 'solidity', 'sql', 'plsql', 'html', 'css', 'sass', 'graphql',  // bahasa skrip, markup, dan bahasa lain
  'angular', 'vue', 'svelte', 'next.js', 'nextjs', 'nuxt', 'node.js', 'nodejs', 'nestjs', 'django', 'flask', 'fastapi', 'spring boot', 'laravel', 'symfony',  // kerangka kerja web (Angular, Vue, Next, Node, Django, Laravel)
  'ruby on rails', 'asp.net', '.net', 'flutter', 'react native', 'jquery', 'bootstrap', 'tailwind', 'redux', 'gatsby',  // kerangka kerja lain dan seluler
  'tensorflow', 'pytorch', 'keras', 'scikit-learn', 'sklearn', 'pandas', 'numpy', 'scipy', 'matplotlib', 'pyspark', 'hadoop', 'airflow', 'kafka', 'dbt',  // data dan pembelajaran mesin
  'snowflake', 'bigquery', 'redshift', 'databricks', 'tableau', 'power bi', 'opencv', 'huggingface', 'langchain', 'openai', 'llm', 'nlp', 'xgboost',  // gudang data, BI, dan AI
  'jupyter', 'mlflow',  // perkakas notebook ML
  'aws', 'gcp', 'azure', 'docker', 'kubernetes', 'k8s', 'terraform', 'ansible', 'jenkins', 'gitlab', 'github actions', 'circleci', 'linux', 'nginx', 'apache',  // cloud, DevOps, dan server
  'redis', 'postgresql', 'postgres', 'mysql', 'mongodb', 'sqlite', 'oracle', 'cassandra', 'elasticsearch', 'rabbitmq', 'grpc', 'firebase', 'supabase',  // basis data dan pesan
  'heroku', 'vercel', 'cloudflare', 'prometheus', 'grafana', 'datadog',  // platform hosting dan pemantauan
  'git', 'github', 'jira', 'figma', 'salesforce', 'photoshop', 'autocad', 'solidworks',  // perkakas kerja dan desain
]

// MASTER_RE: penanda gelar magister: "master's", "master of/degree/in/program", "msc", "meng", "mba", "magister", "s2". DOCTOR_RE (baris di bawah): "phd", "doctorate", "doctoral", "doktor", "s3". CERT_RE: "certified", "certification(s)", "certificate(s)", "sertifikasi", "sertifikat", "bersertifikat", "licensed", "lisensi". Semua `i` dan bertanda batas kata.
const MASTER_RE = /\b(?:master(?:'s|’s|s)|master\s+(?:of|degree|in|program)|m\.?sc|m\.?eng|mba|magister|s2)\b/i
const DOCTOR_RE = /\b(?:ph\.?d|doctorate|doctoral|doktor|s3)\b/i  // penanda gelar doktor
const CERT_RE = /\b(?:certified|certifications?|certificates?|sertifikasi|sertifikat|bersertifikat|licensed|lisensi)\b/i  // penanda sertifikasi atau lisensi

/**
 * COMMON_CAPITALISED: `Set` kata berhuruf kapital yang BUKAN nama perusahaan atau produk (bulan Inggris dan Indonesia, nama hari, "Indonesia", "English", kata ganti seperti "Saya", singkatan umum seperti API, CEO, KPI, salam "Dear", "Regards"). Dikecualikan dari pemeriksaan nama diri.
 */
/** Kata berhuruf kapital di tengah kalimat yang lazim dan bukan nama perusahaan atau produk. */
const COMMON_CAPITALISED = new Set([
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',  // nama bulan dalam bahasa Inggris
  'januari', 'februari', 'maret', 'mei', 'juni', 'juli', 'agustus', 'oktober', 'desember',  // nama bulan dalam bahasa Indonesia
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu', 'minggu',  // nama hari
  'indonesia', 'indonesian', 'english', 'bahasa', 'inggris', 'yes', 'no', 'anda', 'kamu', 'kalian', 'saya', 'kami', 'kita', 'bapak', 'ibu', 'api', 'sdk', 'cto', 'ceo', 'saas', 'kpi', 'okr', 'roi', 'dear', 'regards', 'sincerely', 'thanks', 'thank', 'terima', 'kasih',  // kata umum berhuruf kapital yang bukan nama perusahaan (Indonesia, English, kata ganti, singkatan umum)
])

/**
 * maskPhrases: mengganti frasa tertentu di sebuah teks dengan spasi.
 *
 * Parameter: `text`, `phrases` (daftar frasa). Nilai kembali: teks yang frasanya sudah dibuang. Langkah: tiap frasa dipangkas; frasa yang lebih pendek dari 3 karakter dilewati (terlalu umum); karakter khusus regex dilolos (`escape`) lalu diganti secara tidak peduli huruf besar/kecil dengan spasi.
 * Dipakai untuk membuang judul dan perusahaan lowongan dari jawaban sebelum diperiksa.
 */
const maskPhrases = (text: string, phrases: readonly string[]): string => {
  let out = text  // salinan teks yang akan dimasker
  for (const p of phrases) {  // tiap frasa
    const t = p.trim()  // buang spasi tepi
    // Regex `/[.*+?^${}()|[\]\\]/g` mencari karakter khusus regex; `'\\$&'` menggantinya dengan backslash + karakter itu (`$&` = teks yang cocok), sehingga frasa dicocokkan secara harfiah.
    if (t.length >= 3) out = out.replace(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ')
  }
  return out  // kembalikan teks setelah dimasker
}

/**
 * capitalisedNames: kandidat nama perusahaan, produk, atau sertifikasi dalam sebuah teks.
 *
 * Parameter: `text`. Nilai kembali: larik kata unik. Langkah: pecah menjadi kalimat (setelah `.`, `!`, `?`, atau baris baru), pecah tiap kalimat menjadi token (pemisah spasi dan tanda baca), lalu tiap token diperiksa:
 * kata pertama kalimat yang lebih dari 3 token dilewati (awal kalimat memang berhuruf kapital); akhiran kepemilikan `'s` dan tanda baca akhir dibuang; kata kurang dari 3 huruf dilewati; kata dianggap nama bila berbentuk Kapital + 2 karakter atau lebih,
 * atau singkatan huruf besar (dengan angka opsional), dan tidak ada di `COMMON_CAPITALISED`.
 */
/** Kata berhuruf kapital (atau singkatan huruf besar) di tengah kalimat: kandidat nama perusahaan, produk, atau sertifikasi. */
function capitalisedNames(text: string): string[] {
  const out: string[] = []  // nama yang terkumpul
  // Pemisah kalimat memakai lookbehind `(?<=[.!?])\s+` (pecah tepat setelah tanda akhir kalimat tanpa membuangnya) atau satu baris baru atau lebih (`\n+`).
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    const tokens = sentence.split(/[\s,;:()"“”]+/).filter(Boolean)  // pecah kalimat menjadi token (tanpa tanda baca)
    tokens.forEach((raw, i) => {  // periksa tiap token
      // Kalimat sangat pendek (jawaban kolom, 3 token atau kurang) diperiksa seluruhnya, termasuk kata pertamanya.
      // Awal kalimat panjang selalu berhuruf kapital; kalimat sangat pendek (jawaban kolom) diperiksa seluruhnya.
      if (i === 0 && tokens.length > 3) return
      const word = raw.replace(/['’]s$/i, '').replace(/[.!?'’]+$/g, '')  // buang akhiran 's dan tanda baca di akhir
      if (word.length < 3) return  // terlalu pendek: lewati
      // Dua bentuk nama: `^[A-Z][A-Za-z0-9&+#-]{2,}$` (huruf kapital lalu minimal dua karakter nama, misalnya "Google", "C#") atau `^[A-Z]{2,}[0-9]*$` (singkatan huruf besar, misalnya "AWS", "S3").
      const isName = /^[A-Z][A-Za-z0-9&+#-]{2,}$/.test(word) || /^[A-Z]{2,}[0-9]*$/.test(word)
      if (!isName || COMMON_CAPITALISED.has(word.toLowerCase())) return  // bukan nama, atau kata umum: lewati
      out.push(word)  // simpan sebagai kandidat nama
    })
  }
  return [...new Set(out)]  // buang duplikat
}

// Bagian berikut: pemeriksaan KEGIATAN pemakaian AI atau alat (UAT-043). Bila pertanyaannya "bagaimana kamu memakai AI?" dan jawabannya menyebut "saya memakai AI untuk X, Y, Z", setiap kegiatan X, Y, Z harus ada di fakta kandidat (satu baris yang memuat semua kata kegiatan itu).
// ───────────────────────────────────────────────────────────── kegiatan pemakaian AI atau alat (UAT-043)
// STATUS UAT-043: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts, tests/extension-planner-claim-guards.test.ts) | E2E BELUM

// TOOL_USE_QUESTION_RE: pengenal pertanyaan tentang cara atau alat yang dipakai. Tiga bentuk Inggris: ("how/which/what" ... "use/utilize/leverage/apply" ... "ai/llm/chatgpt/claude/gemini/copilot/assistant/tool/model"), kebalikan urutannya, dan dua bentuk Indonesia ("bagaimana/cara ... menggunakan", "menggunakan ... ai/alat/tools"). Jarak antarkata dibatasi `[^?]{0,60}` agar tidak melompati kalimat lain.
/** Pertanyaan tentang cara atau alat yang dipakai ("How do you use AI in your daily work?", "Which AI assistants do you use?"). */
const TOOL_USE_QUESTION_RE =
  /\b(?:how|which|what)\b[^?]{0,60}\b(?:use|using|used|utili[sz]e|leverage|apply)\b[^?]{0,60}\b(?:ai|llms?|chatgpt|claude|gemini|copilot|assistants?|tools?|models?)\b|\b(?:ai|llms?|chatgpt|claude|gemini|copilot|assistants?|tools?)\b[^?]{0,60}\b(?:use|using|used|utili[sz]e|leverage)\b|(?:bagaimana|cara)[^?]{0,40}\bmenggunakan\b|\bmenggunakan\b[^?]{0,40}\b(?:ai|alat|tools?)\b/i  // pola pertanyaan "bagaimana kamu memakai AI atau alat"
// USE_FOR_RE: menangkap daftar kegiatan sesudah "for/to help with/to support/untuk/guna" yang mengikuti kata kerja "use/using/utilize/leverage/rely on/apply/menggunakan/memakai". Grup tangkapan `([^.!?\n]+)` berisi sisa kalimat (daftar kegiatan). Flag `g` agar `matchAll` mendapat semua kecocokan.
/** "use AI ... for A, B and C": daftar kegiatan sesudah "for". */
const USE_FOR_RE =
  /\b(?:use[sd]?|using|utili[sz](?:e[sd]?|ing)|leverag(?:e[sd]?|ing)|rely(?:ing)? on|apply(?:ing)?|applied|menggunakan|digunakan|memakai)\b[^.!?\n]*?\b(?:for|to help with|to support|to assist with|untuk|guna)\s+([^.!?\n]+)/gi  // pola daftar kegiatan setelah "for" atau "untuk"
// ACTIVITY_STOP: kata penghubung dan kata isi umum yang dibuang dari kegiatan ("the", "work", "daily", "untuk", "pekerjaan", dst.) supaya yang tersisa hanya kata kegiatan yang bermakna.
const ACTIVITY_STOP = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'to', 'my', 'our', 'and', 'for', 'with', 'work', 'works', 'working', 'task', 'tasks', 'project', 'projects',  // kata penghubung dan kata umum yang diabaikan
  'various', 'daily', 'related', 'general', 'etc', 'process', 'processes', 'purposes', 'things', 'more', 'other', 'others', 'all', 'many', 'some',  // kata umum kegiatan
  'every', 'day', 'also', 'both', 'such', 'as', 'like', 'that', 'this', 'it', 'its', 'is', 'are', 'be', 'by', 'at', 'from', 'saya', 'dan', 'untuk',  // kata ganti dan kata hubung
  'yang', 'di', 'pada', 'dengan', 'kerja', 'pekerjaan', 'tugas', 'proyek', 'sehari', 'hari',  // kata Indonesia umum
])
// GENERIC_ACTIVITIES: kegiatan umum yang wajar untuk alat AI apa pun ("coding", "debugging", "writing", "research", "testing", "documentation", dst.). Tidak dianggap klaim sehingga tidak perlu tertulis di profil.
/** Kegiatan umum yang wajar untuk alat AI apa pun dan tidak perlu tertulis di profil. */
const GENERIC_ACTIVITIES = new Set([
  'coding', 'code', 'programming', 'debugging', 'writing', 'research', 'brainstorming', 'learning', 'productivity', 'automation', 'drafting',  // kegiatan umum pada alat AI: coding, debugging, writing
  'summarizing', 'summarization', 'documentation', 'analysis', 'development', 'testing', 'problem-solving', 'ideation', 'refactoring',  // kegiatan umum lain: dokumentasi, analisis, pengujian
])
// stem: penyederhana kata yang kasar: kata lebih dari 5 huruf dibuang akhiran "ing/ed/es/s"; kata 4 sampai 5 huruf hanya dibuang "s"; kata pendek dibiarkan. Cukup untuk mencocokkan "testing" dengan "tests".
const stem = (w: string): string => (w.length > 5 ? w.replace(/(?:ing|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w)
// wordsOf: memecah teks menjadi kata huruf kecil. Regex: kata diawali huruf/angka, boleh berisi `+ # . -`, dan berakhir huruf/angka/`+`/`#` (agar "c++", "c#", "node.js" utuh), atau satu karakter huruf/angka. `?? []` = larik kosong bila tidak ada kecocokan (`match` mengembalikan null).
const wordsOf = (s: string): string[] => s.toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]/g) ?? []

/**
 * unsupportedActivities: kegiatan di jawaban yang tidak didukung fakta.
 *
 * Parameter: `answer`, `question`, `factsText`. Nilai kembali: paling banyak 3 kegiatan (maksimum 40 karakter masing-masing). Langkah:
 * 1. Bukan pertanyaan pemakaian AI atau alat (`TOOL_USE_QUESTION_RE`) = tidak ada pemeriksaan (larik kosong).
 * 2. Tiap baris fakta diubah menjadi himpunan kata terpotong (`stem`).
 * 3. Dari jawaban, ambil daftar kegiatan sesudah "for/untuk"; kalimat dipotong pada kata ganti orang ("I", "saya") karena klausa baru bukan lagi bagian daftar.
 * 4. Daftar dipecah pada koma, titik koma, "and/dan", "&", "/", "plus", "serta"; kata penghubung dan kegiatan umum dibuang.
 * 5. Kegiatan dianggap didukung bila SEMUA kata terpotongnya muncul bersama di SATU baris fakta (`every` di dalam `some`); kalau tidak, dicatat sebagai tidak didukung.
 */
/** Kegiatan di jawaban (untuk pertanyaan pemakaian AI atau alat) yang kata-katanya tidak ada bersama di satu baris fakta. */
export function unsupportedActivities(answer: string, question: string | undefined, factsText: string): string[] {
  // Tanpa pertanyaan, atau pertanyaannya bukan tentang pemakaian AI/alat, pemeriksaan ini tidak berlaku.
  if (!question || !TOOL_USE_QUESTION_RE.test(question)) return []
  const factLines = factsText.split(/\n+/).map((l) => new Set(wordsOf(l).map(stem)))  // tiap baris fakta menjadi himpunan kata (bentuk dasar kasar)
  const out: string[] = []  // kegiatan yang tidak didukung
  // Mengembalikan `lastIndex` ke 0: regex berflag `g` bersifat stateful (lihat catatan di extractYearClaims).
  USE_FOR_RE.lastIndex = 0
  for (const m of answer.matchAll(USE_FOR_RE)) {  // tiap frasa "pakai AI untuk ..."
    // Klausa baru ("..., and I use Playwright for testing") bukan lagi bagian daftar kegiatan.
    // `m[1]` = daftar kegiatan hasil tangkapan; `split(...)[0]` mengambil bagian sebelum kata ganti orang pertama.
    const tail = m[1].split(/\b(?:i|we|saya|kami)\b/i)[0]
    for (const rawItem of tail.split(/,|;|\band\b|\bdan\b|&|\/|\bplus\b|\bserta\b/i)) {  // pecah daftar kegiatan menjadi butir
      const tokens = wordsOf(rawItem).filter((w) => !ACTIVITY_STOP.has(w) && !GENERIC_ACTIVITIES.has(w))  // kata penting kegiatan (tanpa kata umum)
      if (tokens.length === 0) continue  // tidak ada kata penting: lewati
      const stems = tokens.map(stem)  // bentuk dasar kata kegiatan
      // Didukung bila ada satu baris fakta yang memuat semua kata kegiatan; bila ya, dilewati (`continue`).
      if (factLines.some((line) => stems.every((t) => line.has(t)))) continue
      out.push(tokens.join(' ').slice(0, 40))  // tidak ada baris fakta yang memuat semua kata: tidak didukung (paling banyak 40 karakter)
    }
  }
  // Duplikat dibuang, dan hasil dibatasi tiga (`slice(0, 3)`) supaya log alasan tidak membengkak.
  return [...new Set(out)].slice(0, 3)
}

/**
 * mentioned: true bila nama (atau salah satu padanannya dari `synonymsOf`) ada di korpus sebagai kata utuh. Kedua parameter huruf kecil.
 */
/** `name` (huruf kecil) atau padanannya ada di teks (huruf kecil) sebagai token utuh. */
const mentioned = (corpusLower: string, nameLower: string): boolean => synonymsOf(nameLower).some((n) => hasWholeToken(corpusLower, n))

/**
 * checkEssayGrounding: fungsi utama: memeriksa satu jawaban esai terhadap fakta kandidat.
 *
 * Parameter: `input` (GroundingInput). Nilai kembali: `GroundingResult`. Fungsi murni. Ada delapan pemeriksaan berurutan (lihat komentar di tiap nomor); alasan dikumpulkan lalu dibuang duplikatnya.
 * Kalau diubah: melonggarkan satu pemeriksaan membuat jenis klaim itu lolos tanpa dasar; mempersempit membuat lebih banyak jawaban ditolak sehingga pengguna ditanya lebih sering.
 */
export function checkEssayGrounding(input: GroundingInput): GroundingResult {
  const reasons: string[] = []  // alasan penolakan yang terkumpul
  const facts = input.factsText.toLowerCase()  // fakta kandidat dalam huruf kecil
  // `allowedCorpus`: korpus huruf kecil yang diizinkan menjadi dasar klaim: fakta ditambah teks lowongan (judul, perusahaan, lokasi).
  const allowedCorpus = `${facts} ${String(input.jobText ?? '').toLowerCase()}`
  // Nama peran dan perusahaan yang dilamar boleh disebut: dibuang dari teks yang diperiksa supaya "Team Lead" pada judul
  // lowongan tidak dianggap klaim kepemimpinan.
  // Teks lowongan dipecah pada `|` atau baris baru menjadi frasa, lalu frasa itu dibuang dari jawaban (`maskPhrases`).
  const jobPhrases = String(input.jobText ?? '').split(/[|\n]+/)
  // Tautan dan alamat email bukan klaim (kolom URL dijaga di tempat lain); nama situs di dalamnya tidak dihitung sebagai teknologi.
  // Setelah frasa lowongan dibuang, tautan (`http(s)://...`, `www....`) dan alamat email dihapus dengan regex (diganti spasi), karena nama situs di dalamnya bukan klaim teknologi.
  const answer = maskPhrases(input.answer, jobPhrases).replace(/\bhttps?:\/\/\S+|\bwww\.\S+|\b[\w.+-]+@[\w-]+\.[\w.-]+/gi, ' ')
  const answerLower = answer.toLowerCase()  // jawaban dalam huruf kecil

  // 1. Lama pengalaman: angka harus sama dengan data profil atau tertulis di fakta ("N years").
  // `bare`: mencocokkan jawaban yang HANYA berupa angka (1 sampai 2 digit, desimal opsional, plus opsional). Dipakai untuk kolom "berapa tahun pengalaman" yang dijawab "5".
  const bare = /^\s*(\d{1,2})(?:[.,]\d)?\s*\+?\s*$/.exec(input.answer)
  const yearsClaims = extractYearClaims(answer)  // klaim lama pengalaman di jawaban
  // Jawaban angka polos dihitung sebagai klaim tahun hanya bila pertanyaannya menyebut tahun DAN pengalaman ("years"/"tahun" dan "experience"/"pengalaman").
  if (bare && /\b(?:years?|tahun)\b/i.test(input.question ?? '') && /\b(?:experience|pengalaman)\b/i.test(input.question ?? '')) yearsClaims.push(Number(bare[1]))
  // Angka tahun yang diizinkan: dari `allowedYears` (profil) ditambah angka yang tertulis di fakta ("N years"). `Set` untuk pengecekan cepat.
  const allowedYears = new Set<number>([...(input.allowedYears ?? []), ...extractYearClaims(input.factsText)])
  // Tiap angka klaim yang tidak diizinkan menjadi alasan `years:<angka>`.
  for (const n of yearsClaims) if (!allowedYears.has(n)) reasons.push(`years:${n}`)

  // 2. Ukuran tim: angka yang sama harus tertulis di fakta sebagai ukuran tim.
  // Pemeriksaan 2: angka ukuran tim di jawaban harus tertulis di fakta sebagai ukuran tim juga.
  const allowedTeams = new Set(extractTeamSizeClaims(input.factsText))
  for (const n of extractTeamSizeClaims(answer)) if (!allowedTeams.has(n)) reasons.push(`team_size:${n}`)  // tiap ukuran tim di jawaban yang tidak ada di fakta menjadi alasan `team_size`

  // 3. Kepemimpinan: kelompoknya harus ada di fakta.
  // Pemeriksaan 3: kelompok kepemimpinan di jawaban harus ada di kelompok kepemimpinan dari fakta (alasan `leadership:<kelompok>`).
  const factGroups = leadershipGroups(input.factsText)
  for (const g of leadershipGroups(answer)) if (!factGroups.has(g)) reasons.push(`leadership:${g}`)  // tiap kelompok kepemimpinan di jawaban yang tidak ada di fakta menjadi alasan `leadership`

  // 4. Nama teknologi yang jelas.
  // Pemeriksaan 4: tiap nama teknologi yang jelas dan muncul sebagai kata utuh di jawaban harus disebut juga di fakta atau lowongan; token ambigu dilewati.
  for (const tech of TECH_NAMES) {
    if (AMBIGUOUS_SKILL_TOKENS.has(tech)) continue  // token ambigu: lewati
    if (hasWholeToken(answerLower, tech) && !mentioned(allowedCorpus, tech)) reasons.push(`tech:${tech}`)  // teknologi disebut di jawaban tetapi tidak di fakta atau lowongan: alasan `tech`
  }

  // 5. Gelar magister atau doktor, dan sertifikasi.
  // Pemeriksaan 5: gelar magister, gelar doktor, dan sertifikasi muncul di jawaban tetapi tidak ada di fakta menjadi `degree:master`, `degree:doctor`, atau `certification`.
  if (MASTER_RE.test(answer) && !MASTER_RE.test(input.factsText)) reasons.push('degree:master')
  if (DOCTOR_RE.test(answer) && !DOCTOR_RE.test(input.factsText)) reasons.push('degree:doctor')  // gelar doktor tanpa dasar
  if (CERT_RE.test(answer) && !CERT_RE.test(input.factsText)) reasons.push('certification')  // sertifikasi tanpa dasar

  // 6. Nama diri berhuruf kapital (perusahaan, produk, sertifikasi) yang tidak ada di fakta atau lowongan.
  // Pemeriksaan 6: tiap nama diri berhuruf kapital yang tidak ada di fakta atau lowongan menjadi `name:<kata>`. Bila kata itu sudah ditolak sebagai teknologi, dilewati agar tidak ganda.
  for (const name of capitalisedNames(answer)) {
    const lower = name.toLowerCase()  // nama dalam huruf kecil
    if (reasons.includes(`tech:${lower}`)) continue  // sudah ditolak sebagai teknologi: lewati
    if (!mentioned(allowedCorpus, lower)) reasons.push(`name:${name}`)  // nama tidak ada di fakta atau lowongan: alasan `name`
  }

  // 7. Kegiatan yang disebut untuk pertanyaan pemakaian AI atau alat (UAT-043): "design tokens", "UX review" yang tidak ada di profil.
  // Pemeriksaan 7: kegiatan yang tidak didukung fakta menjadi `activity:<kegiatan>`. Memakai jawaban asli (`input.answer`), bukan yang sudah dimasker.
  for (const a of unsupportedActivities(input.answer, input.question, input.factsText)) reasons.push(`activity:${a}`)

  // Pemeriksaan 8 (di bawah): bila `claimFacts` diberikan, `findClaimGuardViolations` memeriksa klaim kemahiran bahasa, IPK, dan tahun penghargaan terhadap fakta resmi, dan `violationCodes` mengubahnya menjadi kode alasan.
  // STATUS UAT-060: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
  // STATUS UAT-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
  // STATUS BL-025: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/essay-grounding-g1.test.ts) | E2E BELUM
  // 8. Kemahiran bahasa, IPK, tahun penghargaan (UAT-060, UAT-025, BL-025). Dilewati bila pemanggil tidak memberi fakta.
  if (input.claimFacts) reasons.push(...violationCodes(findClaimGuardViolations(input.answer, input.claimFacts)))

  // Hasil akhir: `ok` bila tidak ada alasan; `reasons` tanpa duplikat (`[...new Set(...)]`).
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] }
}
