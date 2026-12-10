// Pembantu teks dari mcp/shared/utils.ts: hasTerm (apakah istilah ada di teks ternormalisasi), isRemoteFriendlyLocation (lokasi remote yang tidak
// dibatasi negara lain), matchesLocation (lokasi lowongan cocok dengan preferensi), normalizeText (huruf kecil, buang tanda baca), tokenize (pecah jadi kata).
/*
 * =====================================================================================================
 * services/job-ranking.service.ts  |  SKOR PERINGKAT HYBRID "C1" UNTUK SATU LOWONGAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Menghitung skor 0..100 yang menyatakan seberapa cocok SATU lowongan dengan pencarian dan profil pengguna, beserta alasan
 *   yang bisa dibaca manusia (reasons) dan rincian komponennya (breakdown). Perhitungannya deterministik (rumus, bukan LLM):
 *   hasil sama untuk masukan sama, murah, dan bisa diaudit. Fungsi utamanya rankJobC1(job, ctx).
 *
 * POSISI DI ALUR APPLIFY
 *   POST /api/automation/search             (api/routes/automation.ts)
 *     -> automationService.searchJobs()     (services/automation.service.ts)
 *     -> aggregateJobs()                    (services/job-aggregation.service.ts)
 *          -> rankJobC1(lowongan, konteks)  <== FILE INI, dipanggil sekali per lowongan yang lolos saringan
 *   Hasilnya (rank_score, score_reasons, score_breakdown) dikirim ke frontend dan dipakai sebagai kunci urutan hasil pencarian.
 *   Tidak ada route yang memanggil file ini langsung; satu-satunya pemakai produksi adalah job-aggregation.service.ts.
 *
 * ANALOGI LARAVEL
 *   Seperti satu class "scorer" murni (tanpa Eloquent) yang dipanggil di dalam $collection->map(...) untuk memberi atribut
 *   `score` pada tiap Job sebelum ->sortByDesc('score').
 *
 * RUMUS RINGKAS
 *   skor mentah = rata-rata berbobot dari komponen yang DATANYA ADA: fit 0.70, freshness 0.15, salary 0.10, workType 0.05
 *                 (bobot komponen yang null dibagi ulang secara proporsional, tidak ada angka karangan)
 *   skor akhir  = bulatkan( skor mentah x locationFactor - seniorityPenalty ), dijepit ke 0..100; null bila fit tidak bisa dihitung
 *   locationFactor: 1.0 (cocok / remote terbuka / tanpa preferensi), 0.85 (lokasi lowongan kosong), 0.8 (di luar target tetapi
 *                   preferensi hanya lunak), 0.55 (di luar target)
 *   seniorityPenalty: 0 / 5 / 15 / 25 sesuai selisih tingkat senioritas
 *
 * DAFTAR ISI
 *   C1_RANKING_WEIGHTS, DAY_MS, BM25_K1       konstanta
 *   ID_EN_SYNONYM_GROUPS                      kelompok sinonim Indonesia-Inggris
 *   RankContext, RankBreakdown, JobRankResult tipe masukan dan keluaran
 *   normalizeLevel, parseYears, levelRangeForCandidate   urusan tingkat senioritas
 *   countTermOccurrences, bm25Saturate, synonymVariantsFor   alat hitung kecocokan teks
 *   computeFreshnessScore, computeSalaryScore, computeWorkTypeScore   komponen skor
 *   rankJobC1                                 fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa tidak memakai LLM untuk menilai kecocokan?
 *   J: Rumus deterministik lebih murah, cepat, bisa diulang dengan hasil sama, dan alasannya bisa ditampilkan ke pengguna (scoreReasons).
 *      LLM tidak dipakai pada tahap pencarian; ia dipakai pada tahap lain (menyusun lamaran).
 *   T: Apa yang terjadi bila lowongan tidak mencantumkan gaji?
 *   J: Komponen salary bernilai null dan tidak ikut dihitung; bobot komponen lain dibagi ulang. Lowongan tidak dihukum karena data kosong.
 *   T: Apakah ini algoritma BM25?
 *   J: Bukan BM25 penuh. Hanya meminjam gagasan "saturasi frekuensi term" (bm25Saturate): kata yang diulang di deskripsi
 *      cepat jenuh sehingga spam kata kunci tidak menang atas kecocokan di judul. Tidak ada IDF maupun normalisasi panjang dokumen.
 *   T: Apa gunanya daftar sinonim?
 *   J: Agar "analis data" menemukan "Data Analyst" dan sebaliknya (ID <-> EN), juga singkatan seperti k8s = kubernetes.
 */
import { hasTerm, isRemoteFriendlyLocation, matchesLocation, normalizeText, tokenize } from '../mcp/shared/utils.js'
// Bentuk satu lowongan yang sudah diseragamkan (mcp/shared/types.ts). `import type` = hanya tipe, tidak ada kode yang dimuat.
import type { JobPosting } from '../mcp/shared/types.js'

// Bobot empat komponen skor (jumlahnya 1.0). `as const` membuat nilainya read-only dengan tipe literal. Kalau diubah: menaikkan fit membuat kecocokan
// kata kunci/skill makin dominan; menaikkan freshness membuat lowongan baru makin diuntungkan. Komponen yang null tidak memakai bobotnya (dibagi ulang).
/**
 * Job Ranking C1 — Penilaian & pemeringkatan lowongan deterministik tanpa panggilan LLM.
 *
 * Pilihan bobot: Catatan 29 C1
 *   - fit (kesesuaian peran & skill dengan sinonim ID/EN + saturasi frekuensi BM25): 0.70
 *   - freshness (usia posted_at):                                                      0.15
 *   - salary (kelengkapan & kecocokan kisaran gaji):                                  0.10
 *   - workType (kecocokan remote / hybrid / on-site):                                  0.05
 * Lalu dikalikan locationFactor (0.55..1.0) dan dikurangi seniorityPenalty (0..25), lalu dijepit 0..100.
 * Komponen yang datanya kosong (fit, freshness, salary, workType) bernilai null dan tidak ikut dihitung:
 * bobot komponen yang tersedia dibagi ulang secara proporsional, tanpa angka sintetis.
 *
 * Mengapa Catatan 29 (0.70/0.15/0.10/0.05) dibanding Catatan 28 (0.75/0.15/0.10):
 * Catatan 28 menggabungkan gaji dan tipe kerja ke satu komponen 0.10. Memisahkan gaji (0.10) dan
 * tipe kerja (0.05) membuat alasan skor (scoreReasons) dapat menjelaskan secara terpisah mengapa
 * lowongan bergaji transparan atau remote unggul, sambil tetap menjaga fit mendominasi (70%).
 */
export const C1_RANKING_WEIGHTS = {
  // Bobot komponen skor: kecocokan peran/skill (fit) paling berat, 70 persen
  fit: 0.7,
  // Kesegaran lowongan 15 persen: lowongan baru lebih diutamakan
  freshness: 0.15,
  // Kisaran gaji 10 persen
  salary: 0.1,
  // Tipe kerja (remote, hybrid, onsite) 5 persen; total keempat bobot = 1,0
  workType: 0.05,
} as const  // nilai tetap, tidak berubah saat program berjalan

// Satu hari dalam milidetik (24 jam x 60 menit x 60 detik x 1000 ms). Pembagi untuk mengubah selisih waktu menjadi hari.
const DAY_MS = 24 * 60 * 60 * 1000
// Parameter k1 saturasi frekuensi term (nilai umum 1.2 sampai 2.0). Makin kecil, makin cepat jenuh.
const BM25_K1 = 1.2

// Daftar kelompok sinonim: setiap kelompok adalah array istilah yang dianggap bermakna sama (peran kerja, skill, teknologi). Tipe `readonly (readonly string[])[]`
// = array read-only berisi array read-only string. Menambah sinonim berarti menambah istilah (huruf kecil) ke kelompok yang tepat.
/** Kelompok sinonim peran & keahlian lintas Bahasa Indonesia <-> Inggris. Setiap entri lowercase. */
export const ID_EN_SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['backend', 'back-end', 'back end', 'server-side', 'api engineer', 'api developer'],  // backend dan variasi penulisannya (ID/EN)
  ['frontend', 'front-end', 'front end', 'ui engineer', 'web developer', 'fe developer'],  // frontend dan variasinya
  ['fullstack', 'full-stack', 'full stack'],  // fullstack dan variasinya
  ['software engineer', 'software developer', 'programmer', 'rekayasa perangkat lunak', 'developer'],  // software engineer, termasuk padanan Indonesia
  ['data analyst', 'analis data', 'bi analyst', 'business intelligence'],  // analis data
  ['data scientist', 'ilmuwan data', 'machine learning engineer'],  // data scientist dan peran machine learning
  ['data engineer', 'data pipeline', 'etl engineer'],  // data engineer
  ['devops', 'sre', 'site reliability', 'platform engineer', 'cloud engineer', 'infrastruktur'],  // devops dan peran infrastruktur cloud
  ['qa', 'quality assurance', 'sdet', 'test engineer', 'automation tester', 'penguji', 'tester', 'software tester', 'software quality engineer', 'engineer in test', 'penguji perangkat lunak'],  // QA dan penguji perangkat lunak
  ['mobile developer', 'android developer', 'ios developer', 'flutter', 'react native'],  // pengembang aplikasi mobile
  ['ui/ux', 'ui ux', 'product designer', 'ux designer', 'ui designer', 'desainer produk'],  // desain UI/UX dan produk
  ['product manager', 'manajer produk', 'product owner'],  // manajer produk
  ['intern', 'internship', 'magang', 'pkl', 'trainee'],  // magang dan sejenisnya
  ['accountant', 'akuntan', 'accounting', 'akuntansi', 'finance', 'keuangan'],  // akuntansi dan keuangan
  ['marketing', 'pemasaran', 'digital marketing', 'growth'],  // pemasaran
  ['sales', 'penjualan', 'business development', 'account executive'],  // penjualan dan pengembangan bisnis
  ['hr', 'human resources', 'sumber daya manusia', 'sdm', 'recruiter', 'talent acquisition'],  // SDM dan rekrutmen
  ['javascript', 'js', 'ecmascript'],  // JavaScript
  ['typescript', 'ts'],  // TypeScript
  ['react', 'reactjs', 'react.js', 'react js'],  // React
  ['next.js', 'nextjs', 'next js'],  // Next.js
  ['node.js', 'nodejs', 'node js', 'node'],  // Node.js
  ['golang', 'go language'],  // Go
  ['postgresql', 'postgres'],  // PostgreSQL
  ['kubernetes', 'k8s'],  // Kubernetes
  ['docker', 'containerization', 'kontainer'],  // Docker
  ['aws', 'amazon web services'],  // AWS
  ['gcp', 'google cloud', 'google cloud platform'],  // Google Cloud
  ['rest api', 'restful', 'restful api'],  // REST API
  ['ci/cd', 'cicd', 'continuous integration'],  // CI/CD
  ['machine learning', 'ml', 'pembelajaran mesin'],  // machine learning
  ['artificial intelligence', 'ai', 'kecerdasan buatan'],  // kecerdasan buatan
  ['excel', 'microsoft excel', 'spreadsheet'],  // Excel dan spreadsheet
]

/**
 * Konteks penilaian (siapa yang mencari dan apa maunya): keywords (kata kunci), skills (skill profil), location (preferensi lokasi),
 * workTypes (remote/hybrid/on-site yang disukai), experienceLevels (tingkat pengalaman), desiredSalary (target gaji), yearsOfExperience,
 * nowMs (jam acuan untuk tes), softLocation (lokasi hanya preferensi lunak). Semua opsional.
 */
export interface RankContext {
  // Kata kunci pencarian pengguna (judul pekerjaan yang diketik), teks bebas
  keywords?: string
  // Daftar skill pada profil kandidat
  skills?: string[]
  // Lokasi yang diinginkan kandidat, teks bebas seperti Jakarta atau Remote
  location?: string
  // Tipe kerja yang disukai: remote, hybrid, atau onsite
  workTypes?: string[]
  // Tingkat pengalaman yang dipilih kandidat: intern, junior, mid, senior, lead
  experienceLevels?: string[]
  // Gaji yang diharapkan kandidat; null bila belum diisi
  desiredSalary?: number | null
  // Lama pengalaman kerja kandidat dalam tahun; bisa angka atau teks angka
  yearsOfExperience?: number | string | null
  // Waktu sekarang dalam milidetik; bisa diatur supaya tes memberi hasil yang sama setiap kali
  nowMs?: number
  /**
   * True bila `location` hanya preferensi lunak (pengguna memilih "any", lalu dipakai Indonesia dan remote terbuka): lowongan di
   * luar target diturunkan sedikit, bukan dibuang atau dihukum penuh.
   */
  softLocation?: boolean
}

// Rincian skor per komponen (0..100 atau null bila tidak ada data), faktor lokasi, penalti senioritas, dan label bobot efektif (empat angka dipisah garis miring).
export interface RankBreakdown {
  /** null bila tidak ada kata kunci, skill, atau teks lowongan yang bisa dibandingkan. */
  fit: number | null
  /** null bila lowongan tidak mencantumkan tanggal terbit yang valid. */
  freshness: number | null
  /** null bila lowongan tidak mencantumkan kisaran gaji. */
  salary: number | null
  /** null bila lowongan tidak mencantumkan tipe kerja (remote/hybrid/on-site). */
  workType: number | null
  // Pengali lokasi (1,0 bila cocok, lebih kecil bila lokasi tidak cocok)
  locationFactor: number
  // Pengurang skor karena selisih tingkat senioritas, dalam poin
  seniorityPenalty: number
  // Teks bobot efektif setelah komponen kosong dibuang, untuk ditampilkan ke pengguna
  weights: string
}

// Hasil rankJobC1: skor akhir (null bila tidak ada dasar), reasons (daftar alasan siap tampil), kata kunci/skill/sinonim yang cocok, dan breakdown.
export interface JobRankResult {
  /** Skor hybrid deterministik C1 0..100, atau null bila tidak ada dasar kecocokan (selaras dengan matchScore frontend). */
  score: number | null
  // Alasan skor dalam bahasa Indonesia, ditampilkan di kartu lowongan
  reasons: string[]
  // Kata kunci pencarian yang ditemukan di lowongan
  matchedKeywords: string[]
  // Skill profil yang ditemukan di lowongan
  matchedSkills: string[]
  // Istilah yang cocok lewat sinonim Indonesia-Inggris, bukan kata yang sama persis
  matchedSynonyms: string[]
  // Rincian setiap komponen skor, untuk penjelasan ke pengguna
  breakdown: RankBreakdown
}

// Urutan tingkat senioritas sebagai angka: intern 0 < junior 1 < mid 2 < senior 3 < lead 4. Selisih angka dipakai menghitung penalti.
const SENIORITY_RANK: Record<string, number> = {
  // Magang atau trainee = tingkat 0
  intern: 0,
  // Junior atau fresh graduate = 1
  junior: 1,
  // Menengah = 2
  mid: 2,
  // Senior = 3
  senior: 3,
  // Lead, manajer, atau lebih tinggi = 4
  lead: 4,
}

// Mengubah teks tingkat (atau judul) menjadi angka SENIORITY_RANK, atau null bila tidak dikenali. Urutan pengecekan penting: intern, junior, lead
// (principal, head, manager, staff, director, vp), senior, mid. Regex memakai \b (batas kata) agar "sr" tidak cocok di tengah kata lain, dan tanda `|` = atau.
function normalizeLevel(raw?: string | null): number | null {
  // Ubah teks tingkat pengalaman menjadi huruf kecil tanpa tanda baca
  const s = normalizeText(raw)
  // Teks kosong berarti tingkat tidak diketahui
  if (!s) return null
  // Magang, PKL, trainee diberi tingkat 0
  if (/\b(intern|internship|magang|pkl|trainee)\b/.test(s)) return SENIORITY_RANK.intern
  // Junior, entry, associate, fresh graduate diberi tingkat 1
  if (/\b(junior|jr|fresh graduate|entry|associate)\b/.test(s)) return SENIORITY_RANK.junior
  // Lead, manajer, direktur dan sejenisnya dicek sebelum senior, supaya "lead senior" masuk tingkat 4
  if (/\b(principal|lead|head|manager|staff|director|vp)\b/.test(s)) return SENIORITY_RANK.lead
  // Senior diberi tingkat 3
  if (/\b(senior|sr)\b/.test(s)) return SENIORITY_RANK.senior
  // Menengah diberi tingkat 2
  if (/\b(mid|middle|intermediate|menengah)\b/.test(s)) return SENIORITY_RANK.mid
  // Tidak ada kata tingkat yang dikenali: kembalikan null
  return null
}

// Mengubah tahun pengalaman (angka atau teks angka) menjadi angka >= 0, atau null bila tidak sah.
function parseYears(raw: number | string | null | undefined): number | null {
  // Angka non-negatif langsung dipakai
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  // Teks tidak kosong: coba ubah ke angka
  if (typeof raw === 'string' && raw.trim() !== '') {
    // Ubah teks ke angka
    const n = Number(raw.trim())
    // Angka valid dan tidak negatif dikembalikan
    if (Number.isFinite(n) && n >= 0) return n
  }
  // Selain itu tahun pengalaman dianggap tidak diketahui
  return null
}

/**
 * Menentukan rentang tingkat senioritas yang cocok untuk kandidat sebagai pasangan [terendah, tertinggi] (angka SENIORITY_RANK).
 * Prioritas sumber: (1) experienceLevels pilihan pengguna (min dan maks); (2) tahun pengalaman: <1 -> [0,1], <=2 -> [1,2], <=5 -> [1,3], <=8 -> [2,4], selain itu [3,4];
 * (3) tingkat yang tersirat di kata kunci ("junior backend"); (4) null = tidak ada preferensi sehingga tidak ada penalti.
 * `(n): n is number => n !== null` = type guard yang membuang null dari daftar.
 */
function levelRangeForCandidate(ctx: RankContext): [number, number] | null {
  // Pertama: tingkat yang dipilih kandidat secara eksplisit di pengaturan
  const explicitRanks = (ctx.experienceLevels ?? []).map(normalizeLevel).filter((n): n is number => n !== null)
  // Ada pilihan eksplisit: rentang dari tingkat terendah sampai tertinggi yang dipilih
  if (explicitRanks.length > 0) {
    // Contoh pilih junior dan mid: rentang 1 sampai 2
    return [Math.min(...explicitRanks), Math.max(...explicitRanks)]
  }
  // Kedua: tebak rentang dari lama pengalaman (tahun)
  const yrs = parseYears(ctx.yearsOfExperience)
  // Hanya dipakai bila tahun pengalaman lebih dari nol
  if (yrs !== null && yrs > 0) {
    // Kurang dari 1 tahun: magang sampai junior
    if (yrs < 1) return [0, 1]
    // 1 sampai 2 tahun: junior sampai mid
    if (yrs <= 2) return [1, 2]
    // Di atas 2 sampai 5 tahun: junior sampai senior (kandidat mungkin melamar satu tingkat di atas)
    if (yrs <= 5) return [1, 3]
    // Di atas 5 sampai 8 tahun: mid sampai lead
    if (yrs <= 8) return [2, 4]
    // Lebih dari 8 tahun: senior sampai lead
    return [3, 4]
  }
  // Ketiga: bila kata kunci pencarian memuat kata tingkat (misal "senior developer"), pakai itu
  const kwLevel = normalizeLevel(ctx.keywords)
  // Kandidat dianggap hanya mau tingkat itu
  if (kwLevel !== null) return [kwLevel, kwLevel]
  // Tidak ada informasi: tidak ada penalti senioritas
  return null
}

// (Doc singkat lama ada tepat di bawah komentar ini.) Dua mode: frasa berspasi dihitung dengan indexOf berulang (maks 20); kata tunggal dengan regex kata utuh.
/** Hitung jumlah kemunculan kata/frasa `term` pada `normalizedHaystack` (maks. 20 untuk efisiensi). */
function countTermOccurrences(normalizedHaystack: string, term: string): number {
  // Normalkan istilah yang dicari agar sama bentuknya dengan teks lowongan
  const t = normalizeText(term)
  // Istilah kosong atau teks kosong: jumlah 0
  if (!t || !normalizedHaystack) return 0
  // Frasa (ada spasi) dicari sebagai potongan teks biasa
  if (t.includes(' ')) {
    // Penghitung kemunculan
    let count = 0
    // Posisi pencarian saat ini
    let idx = 0
    // Cari kemunculan berikutnya mulai dari posisi terakhir
    while ((idx = normalizedHaystack.indexOf(t, idx)) !== -1) {
      // Hitung satu kemunculan
      count++
      // Lompat melewati frasa yang baru ditemukan agar tidak terhitung ganda
      idx += t.length
      // Batas 20 kemunculan, supaya teks panjang tidak mendominasi skor
      if (count >= 20) break
    }
    // Kembalikan jumlah frasa yang ditemukan
    return count
  }
  // Meng-escape karakter spesial regex di istilah supaya dianggap teks biasa (mis. "c++" atau "node.js"). Pola /[.*+?^${}()|[\]\\]/g = satu karakter dari
  // kumpulan . * + ? ^ $ { } ( ) | [ ] \ ; penggantinya `\\$&` = backslash lalu karakter yang cocok ($& = teks yang cocok).
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Regex kata utuh: `(?:^|\s)` awal teks atau spasi sebelum, lalu istilahnya, lalu `(?=\s|$)` lookahead spasi atau akhir teks (tidak ikut dikonsumsi).
  // Efek: "react" cocok pada "react developer" tetapi tidak pada "reactive". Flag g = semua kemunculan; hasil dibatasi 20.
  const re = new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`, 'g')
  // Ambil semua kemunculan
  const matches = normalizedHaystack.match(re)
  // Batasi paling banyak 20, sama seperti frasa
  return matches ? Math.min(matches.length, 20) : 0
}

// (Doc singkat lama ada tepat di bawah komentar ini.) Rumus: tf*(k1+1) / (tf+k1) / (1+k1) * 1.15. Contoh dengan k1 = 1.2: tf=1 -> sekitar 0.52; tf=2 -> 0.72; tf=5 -> 0.93; tf besar -> mendekati 1.15.
// CATATAN: dokumentasi lama menyebut "0..1", tetapi karena pengali 1.15 nilainya bisa sedikit melebihi 1 untuk tf besar; pemanggil menjepitnya sendiri
// (Math.min(1, ...) atau Math.min(1.15, ...)).
/** Saturasi ala BM25: mengembalikan nilai 0..1 sehingga pengulangan kata di deskripsi cepat jenuh. */
function bm25Saturate(tf: number, k1 = BM25_K1): number {
  // Tidak ada kemunculan: nilai 0
  if (tf <= 0) return 0
  // Rumus saturasi BM25: kemunculan pertama bernilai besar, kemunculan berikutnya makin kecil nilainya; dibagi nilai maksimum teoretis lalu dikali 1,15 agar kata yang sering muncul bisa mendekati 1
  return (tf * (k1 + 1)) / (tf + k1) / (1 + k1) * 1.15
}

/**
 * Mengumpulkan sinonim sebuah istilah. Sebuah kelompok sinonim dipakai bila (a) istilahnya adalah anggota kelompok, atau (b) kata kunci memuat salah satu
 * frasa berspasi kelompok itu dan istilah merupakan salah satu kata penyusun alias di kelompok (agar "data" dari "analis data" ikut dipetakan).
 * Nilai kembali: array alias lain (tanpa istilah itu sendiri dan tanpa duplikat lewat Set).
 */
function synonymVariantsFor(term: string, queryNorm: string): string[] {
  // Ubah istilah ke bentuk normal
  const t = normalizeText(term)
  // Kumpulan padanan; Set mencegah duplikat
  const variants = new Set<string>()
  // Telusuri setiap kelompok sinonim ID/EN
  for (const group of ID_EN_SYNONYM_GROUPS) {
    // Frasa kelompok yang muncul utuh di kueri (misal "software engineer") menandakan pengguna memaksudkan kelompok ini
    const matchesPhraseInQuery = group.some((alias) => alias.includes(' ') && hasTerm(queryNorm, alias))
    // Istilah itu sendiri anggota kelompok
    const matchesTerm = group.includes(t)
    // Cocok bila istilah anggota kelompok, atau frasa kelompok ada di kueri dan istilah adalah salah satu kata dari frasa itu
    if (matchesTerm || (matchesPhraseInQuery && group.some((alias) => alias.split(' ').includes(t)))) {
      // Semua anggota kelompok selain istilah itu menjadi padanan
      for (const alias of group) {
        // Tambahkan padanan
        if (alias !== t) variants.add(alias)
      }
    }
  }
  // Daftar padanan dikembalikan sebagai array
  return [...variants]
}

/**
 * Skor kebaruan (freshness) dari tanggal terbit. Tanggal kosong atau rusak -> skor null (komponen tidak dihitung, bukan 0).
 * Tangga skor menurut usia dalam hari: <=1: 100, <=3: 88, <=7: 72, <=14: 52, <=30: 30, selebihnya 10. Nilai kembali: { score, reason }.
 * Kalau diubah: mengubah angka tangga mengubah seberapa cepat lowongan "basi" turun peringkatnya.
 */
function computeFreshnessScore(postedAt: string | undefined, nowMs: number): { score: number | null; reason: string } {
  // Ubah tanggal terbit (teks ISO) ke milidetik
  const parsed = Date.parse(postedAt ?? '')
  // Tanggal tidak terbaca: tidak diberi skor kesegaran, komponen ini dibuang dari rata-rata
  if (Number.isNaN(parsed)) {
    // Tanpa tanggal terbit tidak ada dasar menilai kebaruan: jangan mengarang skor, bobotnya didistribusikan ulang.
    return { score: null, reason: 'Tanggal terbit belum tercantum' }
  }
  // Umur lowongan dalam hari; tanggal di masa depan dipotong jadi 0
  const ageDays = Math.max(0, (nowMs - parsed) / DAY_MS)
  // Sampai 1 hari: skor 100
  if (ageDays <= 1) return { score: 100, reason: 'Baru diposting (<24 jam)' }
  // 2 sampai 3 hari: skor 88
  if (ageDays <= 3) return { score: 88, reason: 'Diposting 2–3 hari lalu' }
  // Sampai seminggu: skor 72
  if (ageDays <= 7) return { score: 72, reason: 'Diposting minggu ini' }
  // Sampai dua minggu: skor 52
  if (ageDays <= 14) return { score: 52, reason: 'Diposting 1–2 minggu lalu' }
  // Sampai sebulan: skor 30
  if (ageDays <= 30) return { score: 30, reason: 'Diposting 2–4 minggu lalu' }
  // Lebih dari sebulan: skor 10
  return { score: 10, reason: 'Lowongan lama (>30 hari)' }
}

/**
 * Skor gaji. Tanpa angka gaji maupun teks kisaran -> null. Bila pengguna punya target gaji dan lowongan punya batas atas: batas atas >= target -> 100;
 * di bawah target -> max(20, bulatkan(rasio x 85)). Selain itu (gaji ada tetapi tidak ada target) -> 75 ("transparan"). `upper` = salary_max, cadangan salary_min.
 */
function computeSalaryScore(job: JobPosting, desiredSalary?: number | null): { score: number | null; reason: string | null } {
  // Gaji maksimum hanya dipakai bila angka positif
  const maxSal = typeof job.salary_max === 'number' && job.salary_max > 0 ? job.salary_max : null
  // Gaji minimum hanya dipakai bila angka positif
  const minSal = typeof job.salary_min === 'number' && job.salary_min > 0 ? job.salary_min : null
  // Pakai batas atas bila ada, kalau tidak batas bawah
  const upper = maxSal ?? minSal
  // Lowongan bisa hanya mencantumkan teks rentang gaji tanpa angka
  const hasRangeText = typeof job.salary_range === 'string' && job.salary_range.trim().length > 0

  // Tidak ada informasi gaji sama sekali: tanpa skor, komponen ini dibuang
  if (upper === null && !hasRangeText) {
    // Skor kosong dan tanpa alasan
    return { score: null, reason: null }
  }

  // Kandidat mengisi gaji target dan lowongan mencantumkan angka
  if (typeof desiredSalary === 'number' && desiredSalary > 0 && upper !== null) {
    // Batas atas lowongan memenuhi target: skor penuh
    if (upper >= desiredSalary) {
      return { score: 100, reason: 'Kisaran gaji sesuai target' }  // skor penuh
    }
    // Di bawah target: skor proporsional (rasio kali 85), minimal 20
    const ratio = upper / desiredSalary
    // Contoh: gaji lowongan 8 juta, target 10 juta, rasio 0,8, skor 68
    const score = Math.max(20, Math.round(ratio * 85))
    // Alasan ditampilkan ke pengguna
    return { score, reason: 'Gaji tercantum di bawah target' }
  }

  // Kandidat tanpa target gaji, atau lowongan hanya berisi teks rentang: skor 75 karena transparansi gaji
  return { score: 75, reason: 'Kisaran gaji dicantumkan transparan' }
}

// Skor tipe kerja. Tipe tidak diketahui (kosong atau work_type_known === false) -> null. Ada preferensi pengguna: cocok 100, tidak cocok 15. Tanpa preferensi:
// remote 85, hybrid 70, lainnya 55 (tanpa alasan tampil).
function computeWorkTypeScore(job: JobPosting, preferredWorkTypes?: string[]): { score: number | null; reason: string | null } {
  // Normalkan tipe kerja lowongan
  const jobWt = normalizeText(job.work_type)
  // Tipe kerja lowongan kosong: tidak ada dasar menilai, baik dengan maupun tanpa preferensi pengguna.
  // work_type_known === false berarti 'on-site' hanya bawaan (sumber tidak menyebut tipe kerja): sama dengan kosong.
  if (!jobWt || job.work_type_known === false) return { score: null, reason: null }
  // Preferensi tipe kerja kandidat, dinormalkan dan baris kosong dibuang
  const prefs = (preferredWorkTypes ?? []).map((w) => normalizeText(w)).filter(Boolean)
  // Kandidat punya preferensi
  if (prefs.length > 0) {
    // Tipe kerja lowongan ada di preferensi: skor penuh
    if (prefs.includes(jobWt)) {
      return { score: 100, reason: `Tipe kerja cocok (${job.work_type})` }  // tipe kerja lowongan ada di preferensi: skor penuh
    }
    // Tidak ada di preferensi: skor rendah 15
    return { score: 15, reason: `Tipe kerja (${job.work_type}) kurang sesuai preferensi` }
  }
  // Tanpa preferensi: remote bernilai 85
  if (jobWt === 'remote') return { score: 85, reason: 'Mendukung kerja remote' }
  // Hybrid bernilai 70
  if (jobWt === 'hybrid') return { score: 70, reason: 'Skema kerja hybrid' }
  // Onsite atau lainnya bernilai 55 dan tanpa alasan khusus
  return { score: 55, reason: null }
}

/**
 * FUNGSI UTAMA: menghitung skor C1 satu lowongan.
 * Parameter: job (lowongan), ctx (konteks pengguna). Nilai kembali: JobRankResult { score, reasons, matched*, breakdown }. Murni: tanpa DB, tanpa jaringan.
 * Langkah kerja:
 *   1. Normalisasi teks judul dan deskripsi (deskripsi + syarat + skill digabung), kata kunci, dan skill (tanpa duplikat).
 *   2. Cari kecocokan frasa sinonim berspasi ("analis data" <-> "data analyst") untuk bonus.
 *   3. Hitung kecocokan fit: tiap kata kunci bernilai maksimum 3 poin (judul sampai 3.0, deskripsi saja sampai 1.15, sinonim di judul 2.4, sinonim di deskripsi sampai 0.95);
 *      tiap skill bernilai maksimum 2 poin (judul 2.0, deskripsi 1.45 sampai 2.0, sinonim 1.65). fit = bulatkan(poin diperoleh / poin maksimum x 100).
 *   4. Hitung freshness, salary, workType (masing-masing bisa null).
 *   5. Hitung locationFactor dan seniorityPenalty.
 *   6. Gabungkan komponen yang ada dengan bobot dibagi ulang, kalikan locationFactor, kurangi seniorityPenalty, jepit 0..100.
 *   7. Susun daftar alasan (reasons) dan kembalikan hasil.
 * Kasus tepi: tanpa kata kunci dan tanpa skill, atau teks lowongan kosong, fit = null sehingga skor akhir null (bukan 50 karangan).
 * Kalau diubah: menaikkan locationFactor mismatch (0.55) membuat lowongan di luar lokasi target lebih mudah tetap di atas.
 */
export function rankJobC1(job: JobPosting, ctx: RankContext): JobRankResult {
  // Fungsi utama pemeringkat C1: menghitung skor 0 sampai 100 antara satu lowongan dan profil kandidat
  // Jam acuan: nowMs dari konteks (dipakai tes agar hasil tetap) atau waktu sekarang. `??` = pakai nilai kanan bila kiri null/undefined.
  const nowMs = ctx.nowMs ?? Date.now()
  // Judul lowongan dinormalkan (huruf kecil, tanpa tanda baca)
  const titleNorm = normalizeText(job.title)
  // Satu teks besar: deskripsi + semua butir syarat + semua skill, dipisah spasi. `.filter(Boolean)` membuang elemen kosong/undefined; spread `...` memasukkan isi array.
  const descText = [job.description, ...(job.requirements ?? []), ...(job.skills ?? [])].filter(Boolean).join(' ')
  // Teks deskripsi dinormalkan
  const descNorm = normalizeText(descText)
  // Kueri pencarian dinormalkan
  const queryNorm = normalizeText(ctx.keywords)
  // Kata kunci dipecah jadi token tanpa duplikat (Set). `skillTokens` di bawah: nama skill ternormalisasi, hanya yang lebih dari 1 karakter, tanpa duplikat.
  const kwTokens = [...new Set(tokenize(ctx.keywords))]
  // Token skill unik; skill satu huruf dibuang agar tidak mencocokkan secara acak
  const skillTokens = [...new Set((ctx.skills ?? []).map((s) => normalizeText(s)).filter((s) => s.length > 1))]

  // Tiga daftar penampung istilah yang cocok (kata kunci, skill, dan yang cocok lewat sinonim); dikembalikan tanpa duplikat dan dipakai untuk reasons.
  const matchedKeywords: string[] = []
  // Skill profil yang ditemukan
  const matchedSkills: string[] = []
  // Padanan sinonim yang ditemukan
  const matchedSynonyms: string[] = []

  // Mencari kelompok sinonim yang frasanya muncul di kata kunci, lalu memeriksa apakah alias LAIN dari kelompok itu muncul di judul (prioritas) atau deskripsi lowongan.
  // Yang cocok disimpan indeks kelompoknya untuk bonus di bawah. `gi` = indeks kelompok.
  // Cari frasa sinonim multi-kata terlebih dahulu (mis. "analis data" <-> "data analyst").
  const phraseGroupsMatched = new Set<number>()
  // Telusuri semua kelompok sinonim untuk frasa dua kata seperti "software engineer"
  for (let gi = 0; gi < ID_EN_SYNONYM_GROUPS.length; gi++) {
    // Ambil kelompok ke-gi
    const group = ID_EN_SYNONYM_GROUPS[gi]
    // Kelompok relevan bila salah satu aliasnya ada di kueri
    if (group.some((alias) => hasTerm(queryNorm, alias))) {
      // Padanan lain (bukan yang diketik) ada di judul lowongan
      const hitTitle = group.some((alias) => !hasTerm(queryNorm, alias) && hasTerm(titleNorm, alias))
      // Atau, bila tidak di judul, ada di deskripsi
      const hitDesc = !hitTitle && group.some((alias) => !hasTerm(queryNorm, alias) && hasTerm(descNorm, alias))
      // Catat kelompok ini sebagai cocok; dipakai untuk bonus kecil
      if (hitTitle || hitDesc) phraseGroupsMatched.add(gi)
    }
  }

  // `got` = poin yang diperoleh, `max` = poin maksimum yang mungkin. Rasio keduanya menjadi skor fit.
  let got = 0
  // Skor maksimum yang mungkin didapat
  let max = 0

  // Penilaian tiap kata kunci. Urutan prioritas: (1) ada di judul: 2.65 + sampai 0.35 tambahan (saturasi); (2) hanya di deskripsi: dibatasi 1.15;
  // (3) tidak ada: cek sinonim, sinonim di judul 2.4, sinonim di deskripsi sampai 0.95. Judul dibuat jauh lebih berharga daripada deskripsi supaya spam kata kunci di deskripsi kalah.
  for (const t of kwTokens) {
    // Setiap kata kunci bernilai maksimum 3 poin
    max += 3
    // Kemunculan di judul
    const titleTf = countTermOccurrences(titleNorm, t)
    // Kemunculan di deskripsi
    const descTf = countTermOccurrences(descNorm, t)
    if (titleTf > 0) {  // kata kunci ada di judul
      // Judul langsung bernilai penuh (dengan saturasi ringan di deskripsi agar pengulangan bukan faktor penentu).
      got += 2.65 + 0.35 * Math.min(1, bm25Saturate(titleTf + Math.min(descTf, 2) * 0.25))
      // Catat kata kunci cocok
      matchedKeywords.push(t)
    } else if (descTf > 0) {  // kata ada hanya di deskripsi
      // Kemunculan hanya di deskripsi tersaturasi BM25 paling tinggi ~1.15 dari 3.0 supaya spam keyword kalah vs judul.
      got += Math.min(1.15, 1.15 * bm25Saturate(descTf))
      // Catat kata kunci cocok
      matchedKeywords.push(t)
    } else {  // kata tidak ada di judul maupun deskripsi
      // Tidak ada kata yang sama: cari padanan sinonim
      const variants = synonymVariantsFor(t, queryNorm)
      // Ada padanan di judul
      const synTitle = variants.some((v) => countTermOccurrences(titleNorm, v) > 0)
      // Jumlah kemunculan padanan terbanyak di deskripsi
      const synDescTf = variants.reduce((acc, v) => Math.max(acc, countTermOccurrences(descNorm, v)), 0)
      // Padanan di judul: 2,4 poin
      if (synTitle) {  // padanan ada di judul
        // Tambah skor
        got += 2.4
        // Catat kata kunci cocok
        matchedKeywords.push(t)
        // Catat sebagai cocok lewat sinonim
        matchedSynonyms.push(t)
      } else if (synDescTf > 0) {  // padanan ada hanya di deskripsi
        // Padanan hanya di deskripsi: sampai 0,95 poin
        got += Math.min(0.95, 0.95 * bm25Saturate(synDescTf))
        // Catat kata kunci cocok
        matchedKeywords.push(t)
        // Catat sebagai cocok lewat sinonim
        matchedSynonyms.push(t)
      }
    }
  }

  // Penilaian tiap skill profil (maksimum 2 poin): di judul 2.0; hanya di deskripsi 1.45 sampai 2.0 menurut frekuensi; tidak ada tetapi sinonimnya ada 1.65.
  for (const s of skillTokens) {
    // Setiap skill bernilai maksimum 2 poin
    max += 2
    // Kemunculan skill di judul
    const titleTf = countTermOccurrences(titleNorm, s)
    // Kemunculan skill di deskripsi
    const descTf = countTermOccurrences(descNorm, s)
    // Skill ada di judul (2 poin) atau deskripsi (1,45 sampai 2 poin)
    if (titleTf > 0 || descTf > 0) {
      // Tambah skor sesuai lokasi kemunculan
      got += titleTf > 0 ? 2 : 1.45 + 0.55 * Math.min(1, bm25Saturate(descTf))
      // Catat skill cocok
      matchedSkills.push(s)
    } else {  // skill tidak ada di judul maupun deskripsi
      // Skill tidak ada: cari padanan sinonim (misal "js" untuk "javascript")
      const variants = synonymVariantsFor(s, s)
      // Ada padanan di judul atau deskripsi
      const synHit = variants.some((v) => countTermOccurrences(titleNorm, v) > 0 || countTermOccurrences(descNorm, v) > 0)
      // Padanan ditemukan
      if (synHit) {
        // Skor 1,65 poin
        got += 1.65
        // Catat skill cocok
        matchedSkills.push(s)
        // Catat sebagai sinonim
        matchedSynonyms.push(s)
      }
    }
  }

  // Bonus 0.5 poin per kelompok frasa sinonim yang cocok, tidak boleh melewati poin maksimum.
  // Bonus jika frasa peran lintas bahasa cocok penuh (mis. kueri "analis data" pada judul "Data Analyst").
  if (phraseGroupsMatched.size > 0 && max > 0 && got < max) {
    // Terapkan bonus
    got = Math.min(max, got + 0.5 * phraseGroupsMatched.size)
  }

  // Lowongan tanpa judul dan deskripsi tidak bisa dibandingkan.
  // Tanpa kata kunci/skill atau tanpa teks lowongan tidak ada dasar perbandingan. Jangan mengarang skor 50.
  const jobTextEmpty = !titleNorm && !descNorm
  // fit = persentase poin diperoleh terhadap maksimum, dibulatkan dan dijepit 0..100. null bila tidak ada kata kunci/skill (max = 0) atau teks lowongan kosong.
  const fitScore = max === 0 || jobTextEmpty ? null : Math.min(100, Math.max(0, Math.round((got / max) * 100)))
  // Hitung skor kesegaran
  const freshness = computeFreshnessScore(job.posted_at, nowMs)
  // Hitung skor gaji
  const salary = computeSalaryScore(job, ctx.desiredSalary)
  // Hitung skor tipe kerja
  const workType = computeWorkTypeScore(job, ctx.workTypes)

  // Preferensi lokasi. `anyLoc` true bila kosong atau "any"/"all"/"semua" (regex ^(any|all|semua)$ tanpa peduli huruf besar-kecil) = tidak ada preferensi lokasi.
  // Faktor lokasi: remote atau cocok atau tanpa preferensi = 1.0; lokasi lowongan kosong = 0.85; mismatch = 0.55.
  const prefLoc = (ctx.location ?? '').trim()
  // Pengguna memilih "any", "all", atau "semua": tidak ada filter lokasi
  const anyLoc = !prefLoc || /^(any|all|semua)$/i.test(prefLoc)
  // Pengali lokasi awal 1,0
  let locationFactor = 1.0
  // Alasan lokasi awal kosong
  let locationReason: string | null = null
  // `openRemote` = lowongan bertipe remote DAN lokasinya kosong atau tidak membatasi ke negara lain; lowongan seperti ini tidak dinilai lokasinya (faktor 1.0).
  // STATUS UAT-022: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/job-ranking-location-g6.test.ts) | E2E BELUM
  // work_type 'remote' hanya membebaskan lowongan dari penilaian lokasi bila teks lokasinya memang tidak membatasi negara
  // lain ("Remote", "APAC - Remote"). Dulu "Remote - USA" (work_type remote karena memuat kata remote) dinilai cocok untuk
  // pelamar di Indonesia dan naik ke atas hasil.
  const locationText = (job.location ?? '').trim()
  // Lowongan remote dengan lokasi terbuka (tanpa lokasi, atau lokasi seperti "anywhere"): tidak dihukum
  const openRemote = normalizeText(job.work_type) === 'remote' && (!locationText || isRemoteFriendlyLocation(locationText))
  // Lokasi hanya dinilai bila ada preferensi dan lowongan bukan remote terbuka. Empat cabang: lokasi lowongan kosong 0.85; cocok 1.0; tidak cocok tetapi preferensi lunak 0.8;
  // tidak cocok 0.55.
  if (!anyLoc && !openRemote) {
    // Lokasi lowongan kosong
    if (!locationText) {
      // Pengali 0,85 karena belum pasti
      locationFactor = 0.85
      // Beri alasan
      locationReason = 'Lokasi belum tercantum'
    } else if (matchesLocation(locationText, prefLoc)) {  // lokasi lowongan cocok dengan lokasi target
      // Pengali penuh
      locationFactor = 1.0
      // Alasan cocok
      locationReason = `Lokasi cocok (${locationText})`
    } else if (ctx.softLocation) {  // mode lunak: lowongan luar Indonesia
      // "any" dari pengguna: tidak ada lokasi yang ditolak, tetapi pelamar di Indonesia melihat lowongan yang bisa diambilnya lebih dulu.
      locationFactor = 0.8
      // Beri alasan
      locationReason = `Di luar Indonesia dan remote terbuka (${locationText})`
    } else {  // lokasi tidak cocok sama sekali
      // Pengali 0,55: lowongan masih tampil tetapi skor turun hampir separuh
      locationFactor = 0.55
      // Beri alasan
      locationReason = `Lokasi di luar target (${locationText})`
    }
  }

  // Penalti senioritas: bila rentang kandidat dan tingkat lowongan sama-sama diketahui, selisih (gap) di luar rentang: 1 -> -5, 2 -> -15, 3 atau lebih -> -25; di dalam rentang -> tanpa penalti.
  // Penalti seniority mismatch bila level kandidat terdefinisi.
  let seniorityPenalty = 0
  // Alasan senioritas awal kosong
  let seniorityReason: string | null = null
  // Rentang tingkat yang cocok untuk kandidat (null bila tidak diketahui)
  const candRange = levelRangeForCandidate(ctx)
  // Tingkat lowongan: dari field experience_level, cadangan menebak dari judul + deskripsi. `??` = pakai kanan hanya bila kiri null.
  const jobLevel = normalizeLevel(job.experience_level) ?? normalizeLevel(`${job.title} ${job.description ?? ''}`)
  // Hanya bila rentang kandidat dan tingkat lowongan diketahui
  if (candRange && jobLevel !== null) {
    // Batas bawah dan atas rentang kandidat
    const [minRank, maxRank] = candRange
    // Selisih di luar rentang: bila di bawah rentang = minRank - jobLevel; di atas rentang = jobLevel - maxRank; di dalam rentang = 0 (ternary bersarang).
    const gap = jobLevel < minRank ? minRank - jobLevel : jobLevel > maxRank ? jobLevel - maxRank : 0
    if (gap === 1) {  // selisih satu tingkat
      // Selisih 1 tingkat: penalti 5 poin
      seniorityPenalty = 5
      // Alasan
      seniorityReason = 'Selisih tipis tingkat senioritas (-5)'
    } else if (gap === 2) {  // selisih dua tingkat
      // Selisih 2 tingkat: penalti 15 poin
      seniorityPenalty = 15
      // Alasan
      seniorityReason = 'Penalti ketidaksesuaian senioritas (-15)'
    } else if (gap >= 3) {  // selisih tiga tingkat atau lebih
      // Selisih 3 atau lebih: penalti 25 poin
      seniorityPenalty = 25
      // Alasan
      seniorityReason = 'Penalti ketidaksesuaian senioritas jauh (-25)'
    } else {  // tidak ada selisih
      // Tingkat sesuai: tanpa penalti
      seniorityReason = 'Tingkat pengalaman sesuai'
    }
  }

  // Kumpulkan hanya komponen yang punya data (skor tidak null) lengkap dengan bobotnya.
  // Komponen tanpa data tidak ikut dihitung. Bobot komponen tersedia didistribusikan ulang secara proporsional,
  // supaya gaji yang tidak dicantumkan tidak menjadi angka sintetis dan tidak menghukum lowongan.
  // Kumpulkan komponen yang punya skor beserta bobotnya
  const components: Array<{ weight: number; score: number }> = []
  // Komponen fit dimasukkan bila ada skornya
  if (fitScore !== null) components.push({ weight: C1_RANKING_WEIGHTS.fit, score: fitScore })
  // Komponen kesegaran
  if (freshness.score !== null) components.push({ weight: C1_RANKING_WEIGHTS.freshness, score: freshness.score })
  // Komponen gaji
  if (salary.score !== null) components.push({ weight: C1_RANKING_WEIGHTS.salary, score: salary.score })
  // Komponen tipe kerja
  if (workType.score !== null) components.push({ weight: C1_RANKING_WEIGHTS.workType, score: workType.score })
  // Jumlah bobot komponen yang tersedia. Dipakai membagi ulang bobot agar total tetap 1.0 (normalisasi).
  // Total bobot komponen yang ada; komponen tanpa skor dibuang sehingga bobot sisanya dinormalkan
  const totalWeight = components.reduce((sum, c) => sum + c.weight, 0)
  // Bobot efektif tiap komponen untuk label (0 bila komponen tidak ada), dalam urutan fit/freshness/salary/workType.
  // Bobot efektif untuk label tampilan
  const effectiveWeights = [
    // Fit
    fitScore !== null ? C1_RANKING_WEIGHTS.fit : 0,
    // Kesegaran
    freshness.score !== null ? C1_RANKING_WEIGHTS.freshness : 0,
    // Gaji
    salary.score !== null ? C1_RANKING_WEIGHTS.salary : 0,
    // Tipe kerja
    workType.score !== null ? C1_RANKING_WEIGHTS.workType : 0,
  ]
  // Label bobot efektif, mis. "0.70/0.15/0.10/0.05" bila semua ada; `toFixed(2)` memformat dua desimal.
  // Label bobot efektif, misal "0.82/0.18/0.00/0.00"
  const weightsLabel = totalWeight > 0
    // Tiap bobot dibagi total bobot
    ? effectiveWeights.map((w) => (w / totalWeight).toFixed(2)).join('/')
    // Tidak ada komponen: label nol semua
    : '0.00/0.00/0.00/0.00'
  // Rata-rata berbobot: jumlah(bobot x skor) dibagi jumlah bobot. Padanan: SUM(weight*score)/SUM(weight) hanya untuk komponen yang tersedia.
  // Skor rata-rata berbobot sebelum pengali lokasi dan penalti
  const rawWeighted = totalWeight > 0
    // Jumlah bobot kali skor, dibagi total bobot
    ? components.reduce((sum, c) => sum + c.weight * c.score, 0) / totalWeight
    // Tidak ada komponen: 0
    : 0
  // Skor akhir: null bila fit tidak bisa dihitung; selain itu bulatkan(rawWeighted x locationFactor - seniorityPenalty) dan jepit 0..100.
  // Skor akhir null bila fit tidak bisa dihitung (data kurang), supaya lowongan tidak diberi skor palsu
  const score = fitScore === null
    // Null
    ? null
    // Skor akhir = rata-rata berbobot kali pengali lokasi, dikurangi penalti senioritas, dibulatkan dan dibatasi 0 sampai 100
    : Math.min(100, Math.max(0, Math.round(rawWeighted * locationFactor - seniorityPenalty)))

  // Susun alasan berurutan yang tampil ke pengguna: kecocokan fit (atau penjelasan data kurang), sinonim (maks 3), freshness, gaji, tipe kerja, lokasi, senioritas.
  // Daftar alasan yang tampil di kartu lowongan
  const reasons: string[] = []
  // Fit tidak bisa dihitung
  if (fitScore === null) {
    // Beri tahu pengguna mengapa
    reasons.push('Data skill/kata kunci belum cukup untuk menghitung skor kecocokan')
  } else {  // fit bisa dihitung
    // Alasan kecocokan dalam persen
    reasons.push(`Kecocokan peran/skill ${fitScore}%`)
  }
  // Ada kecocokan lewat sinonim
  if (matchedSynonyms.length > 0) {
    // Tampilkan paling banyak 3 istilah unik
    reasons.push(`Kecocokan sinonim ID/EN (${[...new Set(matchedSynonyms)].slice(0, 3).join(', ')})`)
  }
  // Alasan kesegaran
  reasons.push(freshness.reason)
  // Beri tahu gaji tidak tercantum
  if (salary.score === null) reasons.push('Kisaran gaji belum tercantum')
  // Alasan gaji
  if (salary.reason) reasons.push(salary.reason)
  // Alasan tipe kerja
  if (workType.reason) reasons.push(workType.reason)
  // Alasan lokasi
  if (locationReason) reasons.push(locationReason)
  // Alasan senioritas
  if (seniorityReason) reasons.push(seniorityReason)

  // Kembalikan skor, alasan, daftar cocok, dan rincian
  return {
    // Skor akhir (bisa null)
    score,
    // Daftar alasan
    reasons,
    // Hasil dikembalikan dengan daftar tanpa duplikat (`[...new Set(x)]` = ubah ke Set untuk membuang duplikat, lalu kembali ke array).
    matchedKeywords: [...new Set(matchedKeywords)],
    // Skill yang cocok, unik
    matchedSkills: [...new Set(matchedSkills)],
    // Sinonim yang cocok, unik
    matchedSynonyms: [...new Set(matchedSynonyms)],
    // Rincian per komponen
    breakdown: {
      // Skor fit
      fit: fitScore,
      // Skor kesegaran
      freshness: freshness.score,
      // Skor gaji
      salary: salary.score,
      // Skor tipe kerja
      workType: workType.score,
      // Pengali lokasi
      locationFactor,
      // Penalti senioritas
      seniorityPenalty,
      // Label bobot efektif
      weights: weightsLabel,
    },
  }
}
