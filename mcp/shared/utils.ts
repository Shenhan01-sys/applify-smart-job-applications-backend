/*
 * UTILITAS BERSAMA KLIEN SUMBER LOWONGAN (mcp/shared/utils.ts)
 *
 * PERAN FILE
 * Kumpulan fungsi murni (tanpa jaringan, tanpa database) yang dipakai semua klien portal dan layanan agregasi untuk: membersihkan HTML menjadi teks,
 * memecah dan mencocokkan kata kunci pencarian dengan judul/deskripsi lowongan, menyaring dan mencocokkan lokasi (termasuk aturan "remote yang bisa
 * diambil dari Indonesia"), menghitung skor relevansi, menebak tingkat pengalaman, tipe kerja, dan tipe pekerjaan, serta penolong konkurensi. Karena murni,
 * semuanya mudah diuji dengan fixture data nyata (folder mcp/__tests__/).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh semua klien di mcp/<portal>/index.ts (menormalkan data portal ke bentuk `JobPosting` dari mcp/shared/types.ts), oleh services/job-aggregation.service.ts
 *   (filter lokasi, skor kata kunci, deduplikasi), services/job-ingest.service.ts (skor `jobs.match_score`), dan services/job-ranking.service.ts.
 * - Memanggil: tidak ada modul lain (sengaja; modul job-ranking mengimpor file ini, jadi file ini tidak boleh mengimpor balik).
 * - Hasil akhir yang dilihat pengguna: urutan dan daftar kartu di halaman /jobs, termasuk apa yang tersaring dan petunjuk "longgarkan pencarian".
 *
 * ANALOGI LARAVEL
 * Seperti helper global (`app/helpers.php`) atau kelas `Str`/`Arr` berisi banyak fungsi kecil. Bagian pencocokan kata kunci setara scope Eloquent
 * `scopeSearch($query, $keywords)` tetapi dikerjakan di memori PHP/JS setelah data diambil, bukan di SQL, karena data berasal dari API portal, bukan dari database sendiri.
 *
 * DAFTAR ISI (kelompok)
 * - Teks: `decodeEntities`, `htmlToText`, `normalizeText`, `tokenize`, `hasTerm`.
 * - Kata kunci: `KeywordMode`, `WORD_SUFFIXES`, `WORD_ALIASES`, `ALIAS_VETO`, `canonicalKeywordText`, `sameWord`, `aliasesOf`, `wordsHaveTerm`, `keywordTokens`, `keywordHits`,
 *   `keywordScore`, `compareKeywordScore`, `MAX_TITLE_ONLY_TOKENS`, `MODIFIER_TOKENS`, `requiredKeywordTokens`, `matchesTitleKeywords`, `matchesKeywords`, `matchesPortalKeywords`.
 * - Lokasi: `LOCATION_ALIASES`, `LOCATION_ALIAS_GROUPS`, `INDONESIAN_PLACES`, `splitLocations`, `DEFAULT_SEARCH_LOCATION`, `isRemoteFriendlyLocation`, `matchesPlace`, `matchesLocation`, `partitionByLocation`.
 * - Skor dan klasifikasi: `relevanceScore`, `matchScoreOf`, `detectExperienceLevel`, `guessExperienceLevel`, `experienceFields`, `detectWorkType`, `normalizeWorkType`, `workTypeFields`, `normalizeJobType`, `jobTypeFromTitle`.
 * - Konkurensi: `sleep`, `mapWithConcurrency`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Bagaimana skor relevansi dihitung?" `relevanceScore`: tiap token kata kunci yang muncul di JUDUL bernilai 3, di deskripsi saja 1; tiap skill kandidat yang muncul bernilai 2.
 *   Skor = total bobot cocok dibagi bobot maksimum dikali 100. Tidak memakai AI, jadi siapa pun dapat menghitung ulang dengan data yang sama (dapat diverifikasi).
 * - "Kenapa kata kunci diketik 'Intern' tidak mencocokkan 'International'?" Dulu pencocokan awalan bebas (token >= 4 huruf) meloloskan hampir semua lowongan. Sekarang `sameWord` hanya
 *   mengizinkan akhiran umum (s, es, ed, er, ing, ship, ...), sehingga 'intern' cocok dengan 'interns' dan 'internship' tetapi tidak 'international'.
 * - "Kenapa 'Remote - US' tidak lolos untuk filter 'Remote'?" Pengguna ada di Indonesia; remote yang dibatasi ke negara/wilayah lain tidak bisa diambil. `isRemoteFriendlyLocation` menerima
 *   remote tanpa batasan, atau yang menyebut Indonesia atau wilayah luas (APAC, Asia, Global); kata tak dikenal di samping "remote" dianggap tempat dan menolak (lebih aman menyembunyikan yang meragukan).
 * - "Kenapa nilai bawaan 'mid' dan 'on-site' tetap disimpan?" Kolom enum tabel jobs tidak boleh berubah; flag `*_known` membedakan data dari sumber dengan tebakan bawaan agar filter pengguna jujur.
 */
/**
 * Utilitas bersama untuk klien sumber lowongan (MCP clients).
 * Semua fungsi murni (tanpa I/O) supaya mudah diuji dengan fixture.
 */

/**
 * Mengubah entitas HTML umum menjadi karakter asli: `&nbsp;` -> spasi, `&lt;` -> `<`, `&gt;` -> `>`, `&quot;` -> `"`, `&#39;`/`&apos;` -> `'`, `&#123;` (kode angka) -> karakternya, `&amp;` -> `&`.
 * Urutan penting: `&amp;` DIGANTI TERAKHIR agar teks seperti `&amp;lt;` tidak ikut terdekode dua kali menjadi `<`. Flag regex: `g` = semua kemunculan, `i` = abaikan huruf besar-kecil.
 * `(_, n) => String.fromCharCode(Number(n))` : callback pengganti; `n` = angka yang ditangkap `(\d+)`, `_` = seluruh kecocokan yang tidak dipakai.
 */
function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/gi, '&')
}

// (Penjelasan tambahan.) Parameter `html` bertipe `unknown` (bisa apa saja; bukan string atau kosong -> ''). Nilai kembali: teks polos.
// Langkah: (1) bila teks tampak HTML ter-escape (regex `&lt;\/?[a-z]` = "&lt;" lalu opsional "/" lalu huruf, mis. "&lt;p"), dekode dulu; (2) buang blok `<script>` dan `<style>` beserta isinya (regex memakai referensi balik `\1` agar penutupnya sama dengan pembukanya);
// (3) `<br>` menjadi baris baru; penutup `</p|div|li|h1-6|tr>` menjadi baris baru; (4) buang tag lain; (5) dekode entitas; (6) ratakan spasi/tab, rapatkan baris kosong berulang, `trim`.
// Efek samping: tidak ada. Kalau diubah: melewatkan langkah (1) membuat konten Greenhouse (yang berupa HTML ter-escape) tetap berisi tag.
/** Ubah HTML (termasuk HTML yang di-escape, mis. konten Greenhouse) menjadi teks polos. */
export function htmlToText(html: unknown): string {
  if (typeof html !== 'string' || !html) return ''
  // Greenhouse mengirim HTML ter-escape (&lt;p&gt;...) -> decode dulu supaya tag bisa dibuang.
  const src = /&lt;\/?[a-z]/i.test(html) ? decodeEntities(html) : html
  return decodeEntities(
    src
      .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}

// (Penjelasan tambahan.) Rantai langkah: huruf kecil -> `normalize('NFKD')` (memecah huruf beraksen menjadi huruf dasar + tanda diakritik) -> hapus tanda diakritik (rentang Unicode U+0300 sampai U+036F) ->
// ganti karakter di luar `a-z 0-9 + # . / spasi -` dengan spasi (menjaga "c++", "c#", ".net", "node.js") -> rapatkan spasi -> `trim`. `String(s ?? '')` aman untuk null/undefined.
/** Normalisasi teks untuk pencocokan kata kunci (huruf kecil, tanpa tanda baca). */
export function normalizeText(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9+#./\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Kata sambung yang diabaikan saat memecah kueri (Inggris dan Indonesia). `Set` = kumpulan dengan pencarian cepat.
const STOPWORDS = new Set([
  'and', 'or', 'the', 'of', 'for', 'in', 'at', 'a', 'an', 'to', 'with',
  'dan', 'atau', 'di', 'ke', 'dari', 'untuk', 'yang', 'dengan',
])

// (Penjelasan tambahan.) Langkah: normalisasi, pecah per spasi, buang tanda `-`, `.`, `/` di awal dan akhir tiap kata (regex `^[-./]+|[-./]+$`), lalu simpan hanya kata panjang > 1 dan bukan stopword.
/** Pecah kueri kata kunci menjadi token bermakna. */
export function tokenize(query: unknown): string[] {
  return normalizeText(query)
    .split(' ')
    .map((t) => t.replace(/^[-./]+|[-./]+$/g, ''))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
}

// (Penjelasan tambahan.) Cara kerja: kedua string diberi spasi di sekitar titik dan garis miring (`.` dan `/` dijadikan kata sendiri), `hay` dibungkus spasi di kedua ujung supaya pencarian ` kata ` cocok untuk kata utuh.
// Cocok bila ` term ` ada di `hay`; atau, untuk term >= 4 huruf, bila ` term` (awalan kata) ada. Term kosong -> false.
/**
 * Cek apakah `term` muncul sebagai kata utuh di `hay` (hay sudah dinormalisasi).
 * Token >= 4 huruf juga cocok sebagai awalan kata (engineer ~ engineers).
 */
export function hasTerm(hay: string, term: string): boolean {
  const h = ` ${hay} `.replace(/[./]/g, (m) => ` ${m} `)
  const t = term.replace(/[./]/g, (m) => ` ${m} `).replace(/\s+/g, ' ').trim()
  if (!t) return false
  if (h.includes(` ${t} `)) return true
  return t.length >= 4 && h.includes(` ${t}`)
}

// Dua mode saringan kata kunci. Dipakai oleh `matchesKeywords` dan turunannya; pemanggil memilihnya dari asal kueri (diketik pengguna atau turunan profil).
/**
 * Mode saringan kata kunci untuk sumber ATS (lihat matchesKeywords).
 *  - 'title'     : kata kunci yang diketik pengguna. Lowongan harus cocok di JUDUL; deskripsi saja tidak cukup.
 *  - 'relevance' : kueri turunan profil atau Pengaturan Otomasi (jabatan + skill). Cukup satu token cocok.
 */
export type KeywordMode = 'title' | 'relevance'

// Akhiran yang diizinkan agar dua kata dianggap "kata yang sama" oleh `sameWord` (mis. engineer ~ engineers, intern ~ internship).
// STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
// Pencocokan token untuk saringan kata kunci. hasTerm di atas mencocokkan awalan bebas untuk token >= 4 huruf, sehingga
// "intern" cocok dengan "international"/"internal" dan hampir semua deskripsi lolos untuk kata kunci "Intern"
// (data nyata aCommerce: 47 dari 84 lowongan). Di sini hanya akhiran umum yang diizinkan.
const WORD_SUFFIXES = new Set(['s', 'es', 'ed', 'er', 'ers', 'ing', 'ings', 'ship', 'ships'])

// Kamus sinonim jabatan: kunci = kata di kueri, nilai = kata atau frasa lain yang juga dicari di judul (searah). `Readonly<Record<string, readonly string[]>>` = kamus yang tidak bisa diubah isinya: kunci teks, nilai array teks hanya-baca.
// Contoh: kueri "engineer" ikut mencocokkan "developer" dan "programmer"; kueri "magang" mencocokkan "intern". Ada padanan Inggris-Indonesia (analyst-analis, manager-manajer, staff-staf).
/**
 * Sinonim peran, kecil dan eksplisit, searah (kata kueri -> padanan yang ikut dicari di judul). Sebagian besar sama
 * dengan entri ID_EN_SYNONYM_GROUPS di services/job-ranking.service.ts (tidak diimpor dari sana karena modul itu
 * sendiri mengimpor berkas ini).
 *  - "Software Engineer" ~ "Software Developer": engineer mencakup developer dan programmer.
 *  - "Developer" ~ "Software Engineer", tetapi TIDAK mencakup semua judul "Engineer" (Sales Engineer bukan developer).
 *  - Sengaja tidak ada ai ~ machine learning: di job-ranking keduanya kelompok terpisah.
 * Bentuk berakhiran ikut lewat sameWord ("developers", "internship").
 */
// STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
// Keluarga QA: judul nyata memakai "QA", "Quality Assurance" (sudah disamakan jadi qa oleh canonicalKeywordText), "Tester",
// "SDET", "Test Engineer", "Software Quality Engineer", "Software Engineer in Test", dan "Penguji Perangkat Lunak". Sengaja TIDAK memuat
// "quality control" dan "quality engineer" tanpa kata software: di portal Indonesia itu hampir selalu QC produksi/manufaktur atau
// penagihan bank, dan "Manufacturing Quality Engineer" (data nyata Axon dan Anthropic) bukan pengujian perangkat lunak.
const WORD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  engineer: ['developer', 'programmer'],
  developer: ['programmer', 'software engineer'],
  programmer: ['developer', 'software engineer'],
  intern: ['magang'],
  magang: ['intern'],
  qa: ['sdet', 'tester', 'test engineer', 'test automation', 'software quality engineer', 'engineer in test', 'penguji perangkat lunak'],
  tester: ['qa', 'sdet', 'test engineer', 'software quality engineer', 'engineer in test'],
  sdet: ['qa', 'tester', 'test engineer', 'engineer in test'],
  testing: ['qa', 'tester', 'test engineer'],
  // Padanan Indonesia untuk kata jabatan yang paling sering diketik: pengguna menulis "Staf Admin" atau "Data Analyst",
  // lowongan Indonesia menulis "Admin Staff" atau "Analis Data".
  analyst: ['analis'],
  analis: ['analyst'],
  accountant: ['akuntan'],
  akuntan: ['accountant'],
  designer: ['desainer'],
  desainer: ['designer'],
  manager: ['manajer'],
  manajer: ['manager'],
  staff: ['staf'],
  staf: ['staff'],
}

// Aturan pembatal sinonim: bila judul memuat pola tertentu, sinonim itu TIDAK dipakai. Contoh: sinonim "tester" dibatalkan untuk "penetration tester" (peran keamanan, bukan QA). `RegExp` di sini berupa literal regex; `\b` = batas kata; `(er|ers|ing)` = alternatif akhiran.
/**
 * Sinonim yang dibatalkan oleh konteks judul. "Penetration Tester" dan "Security Tester" adalah peran keamanan, bukan QA;
 * "Manufacturing/RF/Hardware Test Engineer" menguji perangkat keras (data nyata Axon). Hanya berlaku untuk pencocokan lewat
 * sinonim; kata yang diketik pengguna sendiri tetap cocok apa adanya.
 */
const ALIAS_VETO: Readonly<Record<string, RegExp>> = {
  tester: /\b(penetration|pen|security|red team|ethical|vulnerability)\s+test(er|ers|ing)\b/,
  'test engineer': /\b(manufacturing|electrical|rf|hardware|mechanical|field operations|production|environmental|calibration|wafer|chip|silicon)\b/,
}

// (Penjelasan tambahan.) Menyatukan penulisan majemuk: "back-end"/"back end" -> "backend", "front end" -> "frontend", "full-stack" -> "fullstack", "quality assurance" -> "qa". `[\s-]` = satu spasi atau tanda hubung; `\b` = batas kata.
/** Samakan penulisan majemuk yang lazim di judul lowongan (sudah dinormalisasi): back-end, full stack, quality assurance. */
function canonicalKeywordText(normalized: string): string {
  return normalized
    .replace(/\bback[\s-]end\b/g, 'backend')
    .replace(/\bfront[\s-]end\b/g, 'frontend')
    .replace(/\bfull[\s-]stack\b/g, 'fullstack')
    .replace(/\bquality assurance\b/g, 'qa')
}

// Memecah teks menjadi kata dengan pemisah spasi, titik, garis miring, atau tanda hubung. `.filter(Boolean)` membuang string kosong.
const matchWords = (s: string): string[] => s.split(/[\s./-]+/).filter(Boolean)

// (Penjelasan tambahan.) Langkah: sama persis -> true. Selain itu tentukan yang pendek dan panjang (destructuring array dengan ternary). True bila kata pendek >= 4 huruf, kata panjang berawalan kata pendek, dan sisanya (akhiran) ada di `WORD_SUFFIXES`.
// Contoh: engineer/engineering tidak cocok (akhiran "ing" ada tetapi "engineer"+"ing" = "engineering", jadi sisa "ing" -> true), intern/international tidak cocok (sisa "national" tidak diizinkan).
/** Kata teks `word` setara dengan kata kueri `term`: sama persis, atau beda akhiran umum (engineer ~ engineering). */
function sameWord(word: string, term: string): boolean {
  if (word === term) return true
  const [short, long] = word.length <= term.length ? [word, term] : [term, word]
  return short.length >= 4 && long.startsWith(short) && WORD_SUFFIXES.has(long.slice(short.length))
}

// (Penjelasan tambahan.) Mencari kunci `WORD_ALIASES` yang sama dengan `term` (termasuk bentuk berakhiran) lalu mengembalikan `[term, ...sinonim]`; tanpa kecocokan hanya `[term]`.
/** Kata kueri beserta sinonimnya; bentuk berakhiran ikut ("engineering" memakai entri "engineer"). */
function aliasesOf(term: string): readonly string[] {
  const key = Object.keys(WORD_ALIASES).find((k) => sameWord(k, term))
  return key ? [term, ...WORD_ALIASES[key]] : [term]
}

// (Penjelasan tambahan.) Apakah daftar kata `words` memuat `term` atau salah satu sinonimnya sebagai urutan kata berurutan (frasa).
// Langkah: untuk tiap alternatif (`term` dan sinonim), pecah menjadi kata `parts`; geser jendela sepanjang `parts` di atas `words`; semua kata di jendela harus `sameWord` dengan padanannya.
// Khusus sinonim, kata teks harus sama persis atau LEBIH PANJANG dari kata sinonim (sinonim "tester" tidak boleh cocok dengan "test"). Bila sinonim terkena `ALIAS_VETO`, hentikan jendela itu (`break`). `joined ??= ...` membuat teks gabungan hanya sekali (malas).
/** Teks (sudah dinormalisasi dan dipecah per kata) memuat `term` atau salah satu sinonimnya. */
function wordsHaveTerm(words: readonly string[], term: string): boolean {
  let joined: string | null = null
  for (const alt of aliasesOf(term)) {
    const parts = matchWords(alt)
    if (parts.length === 0) continue
    const isAlias = alt !== term
    for (let i = 0; i + parts.length <= words.length; i++) {
      // Sinonim hanya cocok dengan kata yang sama panjang atau lebih panjang: alias "tester" tidak boleh cocok dengan kata "test"
      // lewat aturan akhiran (judul "Manufacturing Test Engineer" dulu lolos untuk kueri "QA").
      if (!parts.every((p, k) => (isAlias ? words[i + k] === p || (words[i + k].length > p.length && sameWord(words[i + k], p)) : sameWord(words[i + k], p)))) continue
      if (isAlias && ALIAS_VETO[alt]) {
        joined ??= words.join(' ')
        if (ALIAS_VETO[alt].test(joined)) break
      }
      return true
    }
  }
  return false
}

// (Penjelasan tambahan.) Urutan: normalisasi -> samakan penulisan majemuk -> tokenisasi -> buang duplikat (`new Set`) -> kembali jadi array lewat spread `[...set]`.
/** Token kata kunci untuk pencocokan: tanpa duplikat, penulisan majemuk disamakan, stopword dibuang. */
export function keywordTokens(keywords: unknown): string[] {
  return [...new Set(tokenize(canonicalKeywordText(normalizeText(keywords))))]
}

// Teks apa pun -> daftar kata siap dicocokkan (normalisasi, penyatuan majemuk, pemecahan).
const textWords = (s: unknown): string[] => matchWords(canonicalKeywordText(normalizeText(s)))

// (Penjelasan tambahan.) Menghitung berapa token yang cocok di judul (`title`) dan di judul ATAU deskripsi (`any`). Deskripsi hanya dibaca bila `withDescription` benar (bawaan true) karena deskripsi panjang dan mahal dipecah. Token yang cocok di judul tidak dihitung lagi di deskripsi.
/**
 * Banyak token kueri yang cocok di judul, dan di judul atau deskripsi. Deskripsi hanya dibaca bila `withDescription`
 * (deskripsi panjang, dan pencocokan judul saja sering sudah cukup untuk memutuskan).
 */
function keywordHits(
  job: { title?: string; description?: string },
  tokens: readonly string[],
  withDescription = true,
): { title: number; any: number } {
  const title = textWords(job.title)
  const desc = withDescription ? textWords(job.description) : []
  let inTitle = 0
  let inAny = 0
  for (const t of tokens) {
    if (wordsHaveTerm(title, t)) {
      inTitle++
      inAny++
    } else if (withDescription && wordsHaveTerm(desc, t)) inAny++
  }
  return { title: inTitle, any: inAny }
}

// Hasil penilaian satu lowongan: lihat keterangan tiap properti di bawah.
/** Hasil penilaian kata kunci satu lowongan (lihat keywordScore). */
export interface KeywordScore {
  /** 0-100: bobot token yang cocok (judul 3, deskripsi 1) dibagi bobot maksimum seluruh token. */
  score: number
  /** Jumlah token kueri yang cocok di judul atau deskripsi. */
  matched: number
  /** Jumlah token kueri bermakna (tanpa stopword dan token 1 huruf). */
  total: number
  /** True bila SEMUA token cocok. Kueri tanpa token bermakna dianggap true supaya semua lowongan setara. */
  all: boolean
}

// (Penjelasan tambahan.) Rumus: `got = jumlahCocokJudul * 3 + (jumlahCocokApaPun - jumlahCocokJudul)` (judul bobot 3, hanya-deskripsi bobot 1); `score = got / (jumlahToken * 3) * 100`, dibulatkan dua desimal lewat `Math.round(x * 10000) / 100`.
// Tanpa token bermakna: skor 0 dan `all: true` agar semua lowongan setara.
/**
 * Nilai relevansi kata kunci untuk pengurutan. Kueri dari profil ("Data Analyst SQL Python Tableau") jarang
 * muncul utuh di satu lowongan, jadi kecocokan sebagian tetap dihitung: token di judul berbobot 3, di deskripsi 1,
 * dengan bobot yang sama seperti relevanceScore. Stopword dan token 1 huruf diabaikan oleh tokenize.
 */
export function keywordScore(job: { title?: string; description?: string }, keywords?: string): KeywordScore {
  const tokens = keywordTokens(keywords)
  if (tokens.length === 0) return { score: 0, matched: 0, total: 0, all: true }
  const { title, any } = keywordHits(job, tokens)
  const got = title * 3 + (any - title)
  return {
    score: Math.round((got / (tokens.length * 3)) * 10000) / 100,
    matched: any,
    total: tokens.length,
    all: any === tokens.length,
  }
}

// (Penjelasan tambahan.) Pembanding untuk `Array.sort`: `Number(b.all) - Number(a.all)` mengutamakan yang cocok semua token (true = 1); bila sama (hasil 0, nilai "falsy"), operator `||` jatuh ke selisih skor `b.score - a.score` (urut menurun).
/** Pembanding urutan menurun: lowongan yang cocok dengan SEMUA token dulu, lalu skor bobot (judul > deskripsi). */
export function compareKeywordScore(a: Pick<KeywordScore, 'all' | 'score'>, b: Pick<KeywordScore, 'all' | 'score'>): number {
  return Number(b.all) - Number(a.all) || b.score - a.score
}

// Batas kueri pendek: sampai 3 kata jabatan, semuanya wajib ada di judul; lebih panjang dianggap kueri panjang dengan aturan lebih longgar (lihat `matchesKeywords`).
/** Kueri sependek ini dianggap jabatan yang diketik pengguna: SEMUA katanya harus ada di judul. */
export const MAX_TITLE_ONLY_TOKENS = 3

// Kata penentu jenjang atau jenis kerja (intern, junior, senior, remote, ...). Mereka menaikkan peringkat tetapi tidak menggugurkan lowongan. `ReadonlySet<string>` = Set yang tidak boleh diubah.
// STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
/**
 * Kata penentu jenjang atau jenis kerja yang menyertai jabatan ("QA intern", "Senior Backend", "Data Analyst remote").
 * Kata ini mengurutkan hasil (lowongan yang memuatnya naik, lihat keywordScore) tetapi tidak menggugurkan lowongan: pencari
 * "QA intern" tetap perlu melihat "QA Tester" dan "Junior QA" saat tidak ada magang QA. Sengaja TIDAK memuat "entry" ("Data Entry"
 * adalah jabatan lain) atau "graduate".
 */
const MODIFIER_TOKENS: ReadonlySet<string> = new Set(['intern', 'internship', 'magang', 'trainee', 'junior', 'jr', 'senior', 'sr', 'fresh', 'fresher', 'remote'])

// (Penjelasan tambahan.) `filter` membuang token penentu jenjang; bila setelah itu kosong (kueri hanya berisi penentu, mis. "Intern"), semua token dipakai. Spread `[...tokens]` menyalin array hanya-baca menjadi array biasa.
/**
 * Token yang wajib cocok di judul: kata jabatan tanpa penentu jenjang. Bila kueri HANYA berisi penentu ("Intern"), semuanya
 * wajib, supaya pencarian "Intern" tetap hanya menemukan magang.
 */
export function requiredKeywordTokens(tokens: readonly string[]): string[] {
  const role = tokens.filter((t) => !MODIFIER_TOKENS.has(t))
  return role.length > 0 ? role : [...tokens]
}

// (Penjelasan tambahan.) Versi hanya-judul untuk sumber yang daftar lowongannya tidak menyertakan deskripsi (Greenhouse). Mode 'relevance': minimal satu token cocok di judul. Mode 'title': semua token jabatan cocok di judul bila <= 3 kata, selain itu cukup satu.
/**
 * Prasaring judul untuk sumber yang daftar lowongannya hanya memuat judul (Greenhouse): lolos bila judul sudah
 * memenuhi bagian syarat matchesKeywords yang bisa dinilai tanpa deskripsi. Mode 'title' tidak pernah lebih ketat
 * dari matchesKeywords. Mode 'relevance' sengaja lebih ketat: daftar Greenhouse tidak memuat deskripsi, jadi
 * lowongan yang hanya cocok lewat deskripsi tidak terjangkau tanpa mengunduh semua deskripsi (4-10 MB per papan).
 */
export function matchesTitleKeywords(title: string | undefined, keywords?: string, mode: KeywordMode = 'title'): boolean {
  const tokens = keywordTokens(keywords)
  if (tokens.length === 0) return true
  if (mode === 'relevance') return keywordHits({ title }, tokens, false).title >= 1
  const required = requiredKeywordTokens(tokens)
  const { title: hits } = keywordHits({ title }, required, false)
  if (required.length > MAX_TITLE_ONLY_TOKENS) return hits >= 1
  return hits === required.length
}

// (Penjelasan tambahan.) Alur keputusan di dalam fungsi: kueri kosong -> lolos; mode 'relevance' -> lolos bila ada satu token cocok di mana saja (judul atau deskripsi); mode 'title' -> hitung token jabatan wajib (tanpa penentu jenjang);
// sampai 3 token: semuanya harus ada di JUDUL; lebih dari 3: minimal satu di judul DAN setidaknya setengah (dibulatkan ke atas, `Math.ceil`) di judul atau deskripsi.
// Dua penanda STATUS yang sudah ada di bawah menandai perbaikan UAT-038 dan UAT-003 (BEKU); komentar ini hanya menambah penjelasan.
/**
 * Filter kata kunci untuk lowongan sumber ATS (seluruh isi papan diunduh, jadi disaring di sini).
 *
 * Mode 'title' (bawaan, kata kunci yang diketik pengguna). Token penentu jenjang (intern, junior, senior, remote; lihat
 * requiredKeywordTokens) tidak digugurkan, hanya mengurutkan:
 *  - sampai MAX_TITLE_ONLY_TOKENS kata jabatan: semuanya harus cocok di JUDUL. Kata umum seperti "software"
 *    atau "engineer" ada di hampir semua deskripsi perusahaan teknologi, jadi deskripsi tidak dihitung;
 *  - kueri lebih panjang: sedikitnya satu kata jabatan di judul dan setengah dari kata jabatan di judul atau deskripsi.
 * Mode 'relevance' (kueri turunan profil dan Pengaturan Otomasi, mis. "Web Developer MySQL Supabase"): satu token
 * bermakna di judul atau deskripsi sudah cukup. Urutan hasil ditentukan keywordScore, bukan filter ini. Kata umum yang
 * dulu ikut kueri ("flow", "layout", "team") kini disingkirkan sejak kueri disusun (profile-search-terms.ts), bukan di sini.
 * Kueri kosong (atau hanya stopword) selalu lolos.
 *
 * Riwayat: semula semua token wajib cocok sehingga kueri profil menghasilkan 0 lowongan. Perbaikan 1 Des 2026
 * (384c531) melonggarkannya menjadi satu token di judul ATAU deskripsi untuk semua kueri, sehingga "Software
 * Engineer" meloloskan Key Account Manager yang deskripsinya menyebut software dan engineer (UAT-038, 3 Des 2026).
 */
// STATUS UAT-038: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/greenhouse-discovery.test.ts) | E2E BELUM
// STATUS UAT-003: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru kata kunci kosong, Dealls: 17 dari 17 lowongan software, Footwear Developer hilang, bukti vault 51) | BEKU: jangan ubah
export function matchesKeywords(job: { title?: string; description?: string }, keywords?: string, mode: KeywordMode = 'title'): boolean {
  const tokens = keywordTokens(keywords)
  if (tokens.length === 0) return true
  if (mode === 'relevance') return keywordHits(job, tokens).any > 0
  const required = requiredKeywordTokens(tokens)
  const titleOnly = keywordHits(job, required, false)
  if (required.length <= MAX_TITLE_ONLY_TOKENS) return titleOnly.title === required.length
  if (titleOnly.title < 1) return false
  return keywordHits(job, required).any >= Math.ceil(required.length / 2)
}

// (Penjelasan tambahan.) Lowongan tanpa judul dan tanpa deskripsi dibiarkan lolos (tidak ada dasar menilainya); selain itu memakai `matchesKeywords`.
// STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
/**
 * Saringan kata kunci untuk portal lowongan (Dealls, Kalibrr, JobStreet, LinkedIn). Portal mencocokkan kueri di server secara
 * longgar, termasuk di isi deskripsi: uji langsung 4 Des 2026 untuk "QA intern" di Kalibrr membawa "Campaign Operations Intern"
 * dan "Fullstack Developer Project" (deskripsinya menyebut QA) di samping "Internal Audit Manager" dan "Accounting Intern".
 * Aturannya sama dengan ATS: kata jabatan yang diketik harus ada di JUDUL (lihat matchesKeywords dan requiredKeywordTokens).
 * Bedanya hanya lowongan tanpa judul dan deskripsi, yang dibiarkan lewat karena tidak ada dasar menilainya (GAP-11); skornya null
 * sehingga jatuh ke bawah. Mode 'relevance' (kueri turunan profil): satu token di mana saja cukup.
 */
export function matchesPortalKeywords(job: { title?: string; description?: string }, keywords?: string, mode: KeywordMode = 'title'): boolean {
  if (!normalizeText(job.title) && !normalizeText(job.description)) return true
  return matchesKeywords(job, keywords, mode)
}

// Kamus alias lokasi: kunci = nama yang diketik pengguna, nilai = semua penulisan yang dianggap sama pada teks lowongan. Dilengkapi oleh kode di bawah (loop yang mengisi alias singkatan kota). `Record<string, string[]>` = kamus teks ke array teks.
/** Sinonim lokasi Indonesia yang umum dipakai portal. */
const LOCATION_ALIASES: Record<string, string[]> = {
  indonesia: ['indonesia', 'jakarta', 'bandung', 'surabaya', 'yogyakarta', 'jogja', 'semarang', 'medan',
    'bali', 'denpasar', 'tangerang', 'bekasi', 'depok', 'bogor', 'makassar', 'malang', 'batam', 'balikpapan'],
  jakarta: ['jakarta', 'dki jakarta', 'south jakarta', 'jakarta selatan', 'central jakarta', 'jakarta pusat',
    'jakarta barat', 'jakarta timur', 'jakarta utara', 'west jakarta', 'north jakarta', 'east jakarta'],
  yogyakarta: ['yogyakarta', 'jogja', 'jogjakarta', 'diy', 'daerah istimewa yogyakarta', 'sleman', 'bantul'],
}

// Grup singkatan kota yang setara (mis. 'jaksel' = 'jakarta selatan' = 'south jakarta'). `string[][]` = array berisi array teks.
// Singkatan kota yang lazim diketik pengguna, selaras dengan LOCATION_ALIAS_GROUPS di frontend (jobFilters.ts).
// Tiap anggota grup dipakai sebagai kunci: mencari salah satunya mencocokkan semua anggota lain (dua arah).
const LOCATION_ALIAS_GROUPS: string[][] = [
  ['jaksel', 'jakarta selatan', 'south jakarta'],
  ['jakpus', 'jakarta pusat', 'central jakarta'],
  ['jakbar', 'jakarta barat', 'west jakarta'],
  ['jaktim', 'jakarta timur', 'east jakarta'],
  ['jakut', 'jakarta utara', 'north jakarta'],
  ['sby', 'surabaya'],
  ['bdg', 'bandung'],
  ['smg', 'semarang'],
  ['solo', 'surakarta'],
]
// Dua loop `for...of` bersarang tanpa kurung kurawal: setiap anggota grup dijadikan kunci kamus yang menunjuk ke grup yang sama, sehingga mencari salah satunya mencocokkan semua anggota (dua arah).
for (const group of LOCATION_ALIAS_GROUPS) for (const key of group) LOCATION_ALIASES[key] = group
// Penulisan lain untuk Yogyakarta dan payung satu arah: "jabodetabek" mencakup kelima kotanya,
// tetapi mencari "bogor" tidak ikut mencocokkan lowongan Jakarta.
for (const key of ['jogja', 'jogjakarta', 'diy', 'daerah istimewa yogyakarta']) LOCATION_ALIASES[key] = LOCATION_ALIASES.yogyakarta
LOCATION_ALIASES.jabodetabek = ['jabodetabek', 'jakarta', 'bogor', 'depok', 'tangerang', 'bekasi']
// Lowongan yang menulis lokasi dengan singkatan juga ikut cocok saat mencari "jakarta".
LOCATION_ALIASES.jakarta.push('jaksel', 'jakpus', 'jakbar', 'jaktim', 'jakut')

// Kumpulan semua nama tempat Indonesia yang dikenal: kunci kamus digabung dengan semua nilai (`.flat()` meratakan array bersarang). Dipakai untuk mengenali apakah lokasi pengguna menyebut kota Indonesia.
// Semua nama tempat Indonesia yang dikenal alias di atas (kunci maupun anggota daftar), untuk mengenali
// daftar lokasi pengguna yang berisi kota Indonesia (lihat splitLocations dan matchesLocation).
const INDONESIAN_PLACES = new Set<string>([...Object.keys(LOCATION_ALIASES), ...Object.values(LOCATION_ALIASES).flat()])

// Kata pengisi yang boleh menyertai "Indonesia" pada lokasi tingkat negara tanpa mengubah artinya.
// Kata yang boleh menyertai "Indonesia" pada lokasi tingkat negara: "Indonesia", "Remote, Indonesia", "Indonesia (Hybrid)".
const COUNTRY_LEVEL_FILLER = new Set([
  'remote', 'hybrid', 'wfh', 'onsite', 'on', 'site', 'nationwide', 'seluruh', 'republic', 'republik', 'of',
  'work', 'from', 'home',
])

// (Penjelasan tambahan.) Pecah menurut karakter non-alfanumerik (regex `[^a-z0-9]+`); true bila ada kata 'indonesia' dan SEMUA kata lain hanya 'indonesia' atau pengisi.
/** Lokasi lowongan hanya menyebut negara (tanpa kota), mis. "Indonesia" atau "Remote, Indonesia". Masukan sudah dinormalisasi. */
function isCountryLevelLocation(loc: string): boolean {
  const words = loc.split(/[^a-z0-9]+/).filter(Boolean)
  return words.includes('indonesia') && words.every((w) => w === 'indonesia' || COUNTRY_LEVEL_FILLER.has(w))
}

// (Penjelasan tambahan.) Regex pemisah `[,;/|\n+]+|\s+(?:atau|dan|or|and)\s+` = salah satu dari koma, titik koma, garis miring, garis tegak, baris baru, atau plus (satu atau lebih), ATAU kata penghubung "atau/dan/or/and" yang diapit spasi.
// Hasil: tiap bagian dinormalisasi, kosong dibuang, duplikat dibuang (`new Set`). Aturan khusus: bila lebih dari satu tempat dan ada kota Indonesia lain, kata "indonesia" dibuang agar "Jakarta, Indonesia" tidak melebar ke seluruh Indonesia.
/**
 * Pecah lokasi yang diketik pengguna menjadi daftar tempat (dipisah koma, titik koma, garis miring, garis tegak,
 * atau baris baru), sudah dinormalisasi dan tanpa duplikat. "Jakarta, Indonesia" berarti Jakarta di Indonesia:
 * nama negara dibuang bila ada kota Indonesia lain di daftar, supaya tidak melebar ke seluruh Indonesia.
 */
export function splitLocations(wanted?: string): string[] {
  // Penghubung ("Jakarta atau Remote", "Indonesia dan remote") berlaku seperti koma. Tanpa ini ketikan seperti itu dibaca sebagai
  // satu nama tempat yang tidak cocok dengan lowongan mana pun (contoh isian Pengaturan Agen sebelum UAT-040).
  const places = [...new Set(String(wanted ?? '').split(/[,;/|\n+]+|\s+(?:atau|dan|or|and)\s+/i).map((p) => normalizeText(p)).filter(Boolean))]
  if (places.length > 1 && places.some((p) => p !== 'indonesia' && INDONESIAN_PLACES.has(p))) {
    return places.filter((p) => p !== 'indonesia')
  }
  return places
}

// Lokasi bawaan pencarian ('Indonesia, Remote') saat pengguna tidak mengisi kota. Dipakai oleh services/automation.service.ts dan job-aggregation. 'any' berarti tanpa filter lokasi.
// STATUS UAT-040: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/location-default-remote.test.ts, tests/location-default-service.test.ts) | E2E BELUM
/**
 * Lokasi bawaan pencarian lowongan bila pengguna tidak mengisi kota dan Pengaturan Agen juga kosong: lowongan di Indonesia
 * ATAU lowongan remote yang tidak dibatasi ke negara lain. Dulu bawaannya "Indonesia" saja, sehingga kolom kota yang
 * bertanda "(opsional)" diam-diam membuang semua lowongan remote dan papan perusahaan asing (Airwallex, Kong, Datadog).
 * Ditulis sebagai daftar tempat biasa, jadi pengguna bisa mengetik hal yang sama sendiri. "any" tetap berarti tanpa filter.
 */
export const DEFAULT_SEARCH_LOCATION = 'Indonesia, Remote'

// Rangkaian Set kata di bawah dipakai `isRemoteFriendlyLocation`: `REMOTE_MARKERS` (penanda remote), `REMOTE_OPEN_REGIONS` (wilayah luas yang mencakup Indonesia), `REMOTE_NEUTRAL` (kata yang tidak menyebut tempat), `REMOTE_EXCLUSIONS` (kata yang membuat teks tak bisa dipastikan, ditolak), `REMOTE_PLACE_WORDS` (ketikan pengguna yang berarti remote).
// Penanda lowongan remote pada teks lokasi. "work from home" dikenali terpisah (tiga kata).
const REMOTE_MARKERS = new Set(['remote', 'remotely', 'wfh', 'anywhere', 'worldwide'])
// Wilayah yang mencakup Indonesia: "Remote - APAC", "Remote, Southeast Asia", "Remote - Global".
const REMOTE_OPEN_REGIONS = new Set(['apac', 'asia', 'asean', 'sea', 'southeast', 'pacific', 'global', 'globally', 'everywhere', 'anywhere', 'worldwide'])
// Kata yang tidak menyebut tempat. Kata lain di samping penanda remote dianggap batasan wilayah ("Remote - US East Coast").
const REMOTE_NEUTRAL = new Set([
  'remote', 'remotely', 'wfh', 'work', 'from', 'home', 'anywhere', 'worldwide', 'global', 'globally', 'everywhere', 'international',
  'fully', 'flexible', 'distributed', 'virtual', 'location', 'locations', 'any', 'all', 'open', 'to', 'in', 'or', 'and', 'the', 'of',
  'a', 'for', 'only', 'based', 'first', 'time', 'zone', 'timezone', 'timezones', 'country', 'countries', 'region', 'regions',
])
// "Anywhere except the US" tidak bisa ditentukan dari teks singkat: dianggap terbatas.
const REMOTE_EXCLUSIONS = new Set(['except', 'excluding', 'excl', 'outside', 'not'])
// Ketikan pengguna yang berarti "lowongan remote".
const REMOTE_PLACE_WORDS = new Set(['remote', 'remote only', 'fully remote', 'wfh', 'work from home'])

// (Penjelasan tambahan.) Urutan keputusan: (1) bukan remote (tak ada penanda, dan bukan "work" + "home") -> false; (2) memuat kata pengecualian (except, excluding, outside, not) -> false; (3) memuat wilayah luas atau tempat Indonesia -> true; (4) selain itu true hanya bila SEMUA kata netral (tak menyebut tempat lain).
// Contoh: "Remote" true; "Remote - APAC" true; "Remote - US East Coast" false (kata "us", "east", "coast" dianggap tempat).
/**
 * Lowongan remote yang bisa diambil pelamar di Indonesia, dibaca dari teks lokasinya. Benar bila teks memuat penanda remote
 * DAN (tidak menyebut tempat lain, atau menyebut Indonesia, atau wilayah yang mencakup Indonesia seperti APAC dan Asia).
 * "Remote", "Remote - Worldwide", "APAC - Remote", "Remote (Indonesia)" lolos. "United States (Remote)", "Remote - US East Coast",
 * "Remote-NAMER", "Remote - EU countries", "Ontario - Remote", "Delhi/Mumbai/Bangalore - Remote", "Germany, Remote" ditolak
 * karena dibatasi ke negara atau wilayah lain. Kata yang tidak dikenal di samping "remote" dianggap tempat: lebih baik
 * menyembunyikan lowongan yang meragukan daripada menyajikan lowongan khusus negara lain sebagai cocok untuk Indonesia.
 */
export function isRemoteFriendlyLocation(jobLocation: string | undefined): boolean {
  const words = normalizeText(jobLocation).split(/[^a-z0-9]+/).filter(Boolean)
  const remote = words.some((w) => REMOTE_MARKERS.has(w)) || (words.includes('work') && words.includes('home'))
  if (!remote) return false
  if (words.some((w) => REMOTE_EXCLUSIONS.has(w))) return false
  if (words.some((w) => REMOTE_OPEN_REGIONS.has(w) || INDONESIAN_PLACES.has(w))) return true
  return words.every((w) => REMOTE_NEUTRAL.has(w))
}

// (Penjelasan tambahan.) Tempat yang diminta 'remote' memakai `isRemoteFriendlyLocation`; selain itu ambil daftar alias tempat (atau tempat itu sendiri) dan cocok bila salah satunya muncul sebagai term di lokasi lowongan (`hasTerm`). `Object.hasOwn` mencegah nama seperti "constructor" membaca properti bawaan objek.
/** Cocokkan satu tempat (sudah dinormalisasi) dengan lokasi lowongan yang sudah dinormalisasi. */
function matchesPlace(loc: string, place: string): boolean {
  // "Remote" berarti remote yang bisa diambil dari Indonesia, bukan sekadar teks yang memuat kata remote.
  if (REMOTE_PLACE_WORDS.has(place)) return isRemoteFriendlyLocation(loc)
  // hasOwn: kueri seperti "constructor" atau "toString" tidak boleh membaca properti bawaan Object.
  const candidates = Object.hasOwn(LOCATION_ALIASES, place) ? LOCATION_ALIASES[place] : [place]
  return candidates.some((c) => hasTerm(loc, c))
}

// (Penjelasan tambahan.) Alur: tanpa tempat diminta -> lolos; ada tempat yang cocok -> lolos; bila pengguna menyebut lebih dari satu tempat dengan salah satunya kota Indonesia, lowongan yang lokasinya hanya tingkat negara ("Indonesia", "Remote, Indonesia") ikut lolos; selain itu tidak lolos.
/**
 * Filter lokasi: lolos bila lokasi lowongan memuat salah satu tempat yang diminta (atau aliasnya).
 * Lokasi pengguna dipecah per tempat ("Yogyakarta, Jakarta, Medan"); satu tempat berperilaku seperti dulu.
 * "Remote" dianggap lolos hanya bila kueri lokasi menyebut remote, dan hanya untuk remote yang tidak dibatasi ke negara lain
 * (lihat isRemoteFriendlyLocation): "Remote - US" tidak lolos untuk kueri "Remote".
 * Bila pengguna menyebut lebih dari satu tempat dan salah satunya kota Indonesia, lowongan yang lokasinya hanya
 * "Indonesia" atau "Remote, Indonesia" (tanpa kota) ikut lolos: kota tidak disebut, jadi tidak ada alasan membuangnya.
 */
export function matchesLocation(jobLocation: string | undefined, wanted?: string): boolean {
  const places = splitLocations(wanted)
  if (places.length === 0) return true
  const loc = normalizeText(jobLocation)
  if (places.some((p) => matchesPlace(loc, p))) return true
  return places.length > 1 && places.some((p) => INDONESIAN_PLACES.has(p)) && isCountryLevelLocation(loc)
}

// (Penjelasan tambahan.) Generics `<T>`: bekerja untuk tipe item apa pun; `locationOf` = fungsi yang mengambil teks lokasi dari item. Kembalian: `kept` (lolos), `dropped` (jumlah tidak lolos), `samples` (maksimal 4 contoh lokasi unik yang tersaring, untuk petunjuk ke pengguna).
// STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
/**
 * Pisahkan lowongan yang sudah lolos kata kunci menjadi yang cocok lokasi dan yang tidak. Klien ATS memakainya supaya
 * jumlah lowongan "cocok kata kunci tetapi di luar lokasi" ikut dilaporkan (data.droppedByLocation) dan pengguna yang mendapat
 * 0 hasil tahu apa yang terbuang (lihat buildSearchHints). Contoh lokasi paling banyak 4, tanpa duplikat.
 */
export function partitionByLocation<T>(
  items: readonly T[],
  locationOf: (item: T) => string | undefined,
  wanted?: string,
): { kept: T[]; dropped: number; samples: string[] } {
  const kept: T[] = []
  const samples = new Set<string>()
  let dropped = 0
  for (const item of items) {
    const loc = locationOf(item)
    if (matchesLocation(loc, wanted)) {
      kept.push(item)
      continue
    }
    dropped++
    const text = (loc ?? '').trim()
    if (text && samples.size < 4) samples.add(text)
  }
  return { kept, dropped, samples: [...samples] }
}

// (Penjelasan tambahan.) Parameter: `job` (judul, deskripsi), `keywords`, `skills` (bawaan array kosong). Nilai kembali: `{ score, matchedKeywords, matchedSkills, maxWeight }`.
// Langkah: normalisasi judul dan deskripsi; token kata kunci (unik) dan skill (unik, panjang > 1); tiap token menambah bobot maksimum 3 dan bobot cocok 3 bila di judul, 1 bila hanya di deskripsi; tiap skill menambah maksimum 2 dan cocok 2 bila ada di judul atau deskripsi.
// `maxWeight` = 0 berarti tidak ada dasar penilaian (skor 0 di sini bukan "tidak cocok"). Kalau diubah: mengubah bobot 3/1/2 mengubah urutan semua hasil pencarian dan nilai `jobs.match_score`.
/**
 * Skor relevansi deterministik (0-100) berbasis *weighted keyword overlap*.
 *  - token kueri yang muncul di JUDUL berbobot 3, di deskripsi berbobot 1;
 *  - skill kandidat yang muncul di judul/deskripsi menambah bobot 2;
 * Skor = total bobot yang cocok / total bobot maksimum × 100.
 * Dapat dihitung ulang siapa pun dari data yang sama (tidak memakai LLM).
 * Skor yang sama disimpan ke `jobs.match_score` (lihat matchScoreOf dan job-ingest.service.ts).
 */
export function relevanceScore(
  job: { title?: string; description?: string },
  keywords?: string,
  skills: string[] = [],
): { score: number; matchedKeywords: string[]; matchedSkills: string[]; maxWeight: number } {
  const title = normalizeText(job.title)
  const desc = normalizeText(job.description)
  const kw = [...new Set(tokenize(keywords))]
  const sk = [...new Set(skills.map((s) => normalizeText(s)).filter((s) => s.length > 1))]

  let max = 0
  let got = 0
  const matchedKeywords: string[] = []
  const matchedSkills: string[] = []

  for (const t of kw) {
    max += 3
    if (hasTerm(title, t)) { got += 3; matchedKeywords.push(t) }
    else if (hasTerm(desc, t)) { got += 1; matchedKeywords.push(t) }
  }
  for (const s of sk) {
    max += 2
    if (hasTerm(title, s) || hasTerm(desc, s)) {
      got += 2
      matchedSkills.push(s)
    }
  }
  const score = max === 0 ? 0 : Math.round((got / max) * 100)
  // maxWeight = 0 berarti tidak ada token kueri maupun skill untuk dibandingkan: skor 0 di sini bukan
  // "tidak cocok", melainkan "tidak ada dasar penilaian" (lihat matchScoreOf).
  return { score, matchedKeywords, matchedSkills, maxWeight: max }
}

// (Penjelasan tambahan.) `!(r.maxWeight > 0)` menangkap nol, negatif, dan NaN. Hasil dibulatkan lalu dijepit ke 0..100 dengan `Math.min(100, Math.max(0, ...))`.
/**
 * Nilai yang boleh ditulis ke kolom integer `jobs.match_score`.
 *  - bulat dan terjepit ke 0..100;
 *  - null bila tidak ada dasar penilaian (tidak ada kata kunci dan tidak ada skill): kolom dibiarkan kosong
 *    supaya layar menampilkan "—", bukan "0%" yang seolah-olah berarti tidak cocok.
 */
export function matchScoreOf(r: { score: number; maxWeight: number }): number | null {
  if (!(r.maxWeight > 0) || !Number.isFinite(r.score)) return null
  return Math.min(100, Math.max(0, Math.round(r.score)))
}

// (Penjelasan tambahan.) Urutan pemeriksaan penting: intern -> junior -> lead -> senior -> mid. Regex `\b(...)\b` memeriksa kata utuh; `jr\.?` = "jr" dengan titik opsional. Judul "Senior Manager" jatuh ke 'lead' karena 'manager' diperiksa sebelum 'senior'.
/**
 * Tingkat pengalaman yang TERTULIS di judul/deskripsi (intern, junior, lead, senior, atau mid-level eksplisit),
 * atau null bila tidak ada petunjuk. Dipakai untuk membedakan "diketahui" dari tebakan bawaan 'mid'.
 */
export function detectExperienceLevel(title: string, content = ''): string | null {
  const text = `${title} ${content}`.toLowerCase()
  if (/\b(intern|internship|magang)\b/.test(text)) return 'intern'
  if (/\b(junior|jr\.?|fresh graduate|entry)\b/.test(text)) return 'junior'
  if (/\b(principal|lead|head|manager)\b/.test(text)) return 'lead'
  if (/\b(senior|sr\.?)\b/.test(text)) return 'senior'
  if (/\b(mid[\s-]?level|middle[\s-]?level)\b/.test(text)) return 'mid'
  return null
}

// (Penjelasan tambahan.) `??` memakai 'mid' hanya bila hasil deteksi null.
/** Tebak tingkat pengalaman dari judul/deskripsi. */
export function guessExperienceLevel(title: string, content = ''): string {
  return detectExperienceLevel(title, content) ?? 'mid'
}

// (Penjelasan tambahan.) Mengembalikan dua kolom sekaligus: nilai (bawaan 'mid') dan flag apakah nilai itu benar-benar terbaca dari teks (`detected !== null`).
/**
 * Kolom tingkat pengalaman untuk JobPosting: nilai tetap berupa tebakan ('mid' bila tanpa petunjuk) supaya kolom
 * enum tabel jobs tidak berubah, ditambah penanda `experience_level_known` untuk filter pengguna.
 */
export function experienceFields(title: string, content = ''): { experience_level: string; experience_level_known: boolean } {
  const detected = detectExperienceLevel(title, content)
  return { experience_level: detected ?? 'mid', experience_level_known: detected !== null }
}

// Regex penanda on-site: "on-site", "onsite", "in-office", "work from office", "wfo", "di kantor". `[\s-]?` = spasi atau tanda hubung opsional.
const ONSITE_HINT = /\bon[\s-]?site\b|\bonsite\b|\bin[\s-]office\b|\bwork from office\b|\bwfo\b|\bdi kantor\b/

// (Penjelasan tambahan.) Parameter sisa `...hints` menerima sebanyak apa pun petunjuk (teks, boolean, atau kosong). Boolean true dianggap kata 'remote'. Semua petunjuk digabung, dikecilkan, lalu diperiksa berurutan: hybrid, remote (termasuk "work from home" dan "wfh"), on-site; selain itu null.
/**
 * Tipe kerja yang TERTULIS pada petunjuk ('hybrid', 'remote', atau 'on-site' eksplisit), atau null bila tidak ada
 * petunjuk. Urutan prioritas sama dengan normalizeWorkType: hybrid, lalu remote, lalu on-site.
 */
export function detectWorkType(...hints: Array<string | boolean | undefined | null>): 'on-site' | 'hybrid' | 'remote' | null {
  const text = hints.map((h) => (typeof h === 'boolean' ? (h ? 'remote' : '') : h ?? '')).join(' ').toLowerCase()
  if (text.includes('hybrid')) return 'hybrid'
  if (text.includes('remote') || text.includes('work from home') || text.includes('wfh')) return 'remote'
  if (ONSITE_HINT.test(text)) return 'on-site'
  return null
}

// (Penjelasan tambahan.) Selalu mengembalikan salah satu dari tiga nilai enum tabel jobs; tanpa petunjuk 'on-site'.
/** Normalisasi tipe kerja ke enum tabel jobs: 'on-site' | 'hybrid' | 'remote'. Tanpa petunjuk bernilai 'on-site'. */
export function normalizeWorkType(...hints: Array<string | boolean | undefined | null>): 'on-site' | 'hybrid' | 'remote' {
  return detectWorkType(...hints) ?? 'on-site'
}

// (Penjelasan tambahan.) Pola sama dengan `experienceFields`: nilai + flag diketahui.
/**
 * Kolom tipe kerja untuk JobPosting: `work_type` tetap 'on-site' bila tanpa petunjuk (enum tabel jobs tidak berubah),
 * dan `work_type_known` false menandai bahwa nilai itu hanya bawaan, bukan data dari sumber.
 */
export function workTypeFields(...hints: Array<string | boolean | undefined | null>): { work_type: 'on-site' | 'hybrid' | 'remote'; work_type_known: boolean } {
  const detected = detectWorkType(...hints)
  return { work_type: detected ?? 'on-site', work_type_known: detected !== null }
}

// (Penjelasan tambahan.) Pemeriksaan substring berurutan: part -> part-time; contract/kontrak/temporary -> contract; intern/magang -> internship; freelance -> freelance; selain itu full-time. Nilai ini harus sesuai enum tabel jobs.
/** Normalisasi tipe pekerjaan ke nilai yang diterima tabel jobs. */
export function normalizeJobType(raw?: string | null): string {
  const t = String(raw ?? '').toLowerCase()
  if (t.includes('part')) return 'part-time'
  if (t.includes('contract') || t.includes('kontrak') || t.includes('temporary')) return 'contract'
  if (t.includes('intern') || t.includes('magang')) return 'internship'
  if (t.includes('freelance')) return 'freelance'
  return 'full-time'
}

// (Penjelasan tambahan.) Memakai regex dengan batas kata (`\b`), bukan substring, supaya "international" tidak dibaca "intern". `[\s_-]?` = spasi, garis bawah, atau tanda hubung opsional; `freelancer?` = "freelance" atau "freelancer".
/**
 * Tipe pekerjaan dari judul saja, dengan batas kata. Dipakai untuk sumber tanpa kolom tipe (Greenhouse).
 * Deskripsi tidak dipakai, karena pencocokan substring pada teks bebas salah membaca "international" atau
 * "internal" sebagai magang dan "partner" sebagai paruh waktu.
 */
export function jobTypeFromTitle(title?: string | null): string {
  const t = String(title ?? '').toLowerCase()
  if (/\bpart[\s_-]?time\b|\bparuh waktu\b/.test(t)) return 'part-time'
  if (/\b(contract|contractor|kontrak|temporary)\b/.test(t)) return 'contract'
  if (/\b(intern|interns|internship|magang)\b/.test(t)) return 'internship'
  if (/\bfreelancer?\b/.test(t)) return 'freelance'
  return 'full-time'
}

// Jeda async: `await sleep(500)` menunda 500 ms tanpa memblokir proses (padanan `usleep` yang tidak memblokir). `r` = fungsi resolve Promise yang dipanggil `setTimeout` saat waktu habis.
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// (Penjelasan tambahan.) Jalankan `fn` pada setiap item dengan paling banyak `limit` pekerjaan bersamaan; urutan hasil sama dengan urutan item. Generics `<T, R>` = tipe item dan tipe hasil.
// Cara kerja: sebanyak min(limit, jumlah item) "pekerja" async saling mengambil indeks berikutnya lewat penghitung bersama `next` (aman karena JavaScript satu utas); `Promise.all` menunggu semuanya. Galat satu `fn` menggagalkan seluruhnya. Salinan fungsi serupa ada di api/routes/ai.ts.
/** Jalankan tugas async dengan batas konkurensi. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}
