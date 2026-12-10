// KONSEP MCP singkat: server MCP (mcp/server.ts) memajang tool yang bisa dipanggil klien MCP (agen AI atau worker). File
// ini adalah adapter satu portal di balik tool itu: ia yang melakukan fetch ke API portal, menormalkan jawabannya ke
// `JobPosting`, dan mengembalikan `MCPResponse` (success/data/error). Penjelasan konsep lengkap ada di
// mcp/shared/types.ts.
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
  return s  // mulai rantai penggantian dari teks masukan `s`; tiap `.replace` mengembalikan string baru
    .replace(/&nbsp;/gi, ' ')  // `&nbsp;` (spasi keras) jadi spasi biasa; flag `g` = semua kemunculan, `i` = tak peka huruf besar/kecil
    .replace(/&lt;/gi, '<')  // `&lt;` jadi `<`
    .replace(/&gt;/gi, '>')  // `&gt;` jadi `>`
    .replace(/&quot;/gi, '"')  // `&quot;` jadi tanda petik ganda
    .replace(/&#39;|&apos;/gi, "'")  // `&#39;` atau `&apos;` jadi apostrof
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))  // entitas numerik `&#65;`: tangkap angkanya `(\d+)`, ubah ke karakter lewat `String.fromCharCode`
    .replace(/&amp;/gi, '&')  // `&amp;` terakhir, supaya `&amp;lt;` tidak salah dibaca jadi `<`
}

// (Penjelasan tambahan.) Parameter `html` bertipe `unknown` (bisa apa saja; bukan string atau kosong -> ''). Nilai kembali: teks polos.
// Langkah: (1) bila teks tampak HTML ter-escape (regex `&lt;\/?[a-z]` = "&lt;" lalu opsional "/" lalu huruf, mis. "&lt;p"), dekode dulu; (2) buang blok `<script>` dan `<style>` beserta isinya (regex memakai referensi balik `\1` agar penutupnya sama dengan pembukanya);
// (3) `<br>` menjadi baris baru; penutup `</p|div|li|h1-6|tr>` menjadi baris baru; (4) buang tag lain; (5) dekode entitas; (6) ratakan spasi/tab, rapatkan baris kosong berulang, `trim`.
// Efek samping: tidak ada. Kalau diubah: melewatkan langkah (1) membuat konten Greenhouse (yang berupa HTML ter-escape) tetap berisi tag.
/** Ubah HTML (termasuk HTML yang di-escape, mis. konten Greenhouse) menjadi teks polos. */
export function htmlToText(html: unknown): string {
  if (typeof html !== 'string' || !html) return ''  // bukan string atau string kosong: kembalikan teks kosong
  // Greenhouse mengirim HTML ter-escape (&lt;p&gt;...) -> decode dulu supaya tag bisa dibuang.
  const src = /&lt;\/?[a-z]/i.test(html) ? decodeEntities(html) : html
  return decodeEntities(  // buang tag dulu, lalu dekode entitas HTML pada hasilnya
    src  // `src` = HTML yang sudah di-unescape bila perlu
      .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')  // buang blok `<script>` dan `<style>` beserta isinya (`\1` = nama tag pembuka yang sama; `[\s\S]*?` = isi apa saja, selengkapnya hemat)
      .replace(/<\s*br\s*\/?>/gi, '\n')  // `<br>` atau `<br/>` jadi baris baru
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')  // penutup blok (p, div, li, h1-h6, tr) jadi baris baru supaya paragraf tidak menempel
      .replace(/<[^>]+>/g, ' '),  // sisa tag HTML lain diganti spasi (`[^>]+` = apa pun sampai `>`)
  )
    .replace(/[ \t]+/g, ' ')  // rapatkan spasi dan tab berurutan jadi satu spasi
    .replace(/\n\s*\n+/g, '\n')  // beberapa baris kosong berurutan jadi satu baris baru
    .trim()  // buang spasi di awal dan akhir
}

// (Penjelasan tambahan.) Rantai langkah: huruf kecil -> `normalize('NFKD')` (memecah huruf beraksen menjadi huruf dasar + tanda diakritik) -> hapus tanda diakritik (rentang Unicode U+0300 sampai U+036F) ->
// ganti karakter di luar `a-z 0-9 + # . / spasi -` dengan spasi (menjaga "c++", "c#", ".net", "node.js") -> rapatkan spasi -> `trim`. `String(s ?? '')` aman untuk null/undefined.
/** Normalisasi teks untuk pencocokan kata kunci (huruf kecil, tanpa tanda baca). */
export function normalizeText(s: unknown): string {
  return String(s ?? '')  // `String(s ?? '')`: null atau undefined jadi teks kosong, lainnya diubah ke string
    .toLowerCase()  // huruf kecil semua
    .normalize('NFKD')  // pecah huruf beraksen jadi huruf dasar + tanda aksen (mis. "é" jadi "e" + "´")
    .replace(/[\u0300-\u036f]/g, '')  // buang tanda aksen (rentang Unicode U+0300 sampai U+036F)
    .replace(/[^a-z0-9+#./\s-]/g, ' ')  // karakter di luar a-z, 0-9, `+ # . /`, spasi, dan `-` diganti spasi (menjaga "c++", "c#", ".net")
    .replace(/\s+/g, ' ')  // rapatkan spasi berurutan
    .trim()  // buang spasi di tepi
}

// Kata sambung yang diabaikan saat memecah kueri (Inggris dan Indonesia). `Set` = kumpulan dengan pencarian cepat.
const STOPWORDS = new Set([
  'and', 'or', 'the', 'of', 'for', 'in', 'at', 'a', 'an', 'to', 'with',  // kata sambung Inggris
  'dan', 'atau', 'di', 'ke', 'dari', 'untuk', 'yang', 'dengan',  // kata sambung Indonesia
])

// (Penjelasan tambahan.) Langkah: normalisasi, pecah per spasi, buang tanda `-`, `.`, `/` di awal dan akhir tiap kata (regex `^[-./]+|[-./]+$`), lalu simpan hanya kata panjang > 1 dan bukan stopword.
/** Pecah kueri kata kunci menjadi token bermakna. */
export function tokenize(query: unknown): string[] {
  return normalizeText(query)  // normalkan kueri dulu (huruf kecil, tanpa tanda baca)
    .split(' ')  // pecah jadi kata per spasi
    .map((t) => t.replace(/^[-./]+|[-./]+$/g, ''))  // buang tanda `-`, `.`, `/` di awal dan akhir tiap kata
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))  // simpan hanya kata lebih dari 1 huruf yang bukan stopword
}

// (Penjelasan tambahan.) Cara kerja: kedua string diberi spasi di sekitar titik dan garis miring (`.` dan `/` dijadikan kata sendiri), `hay` dibungkus spasi di kedua ujung supaya pencarian ` kata ` cocok untuk kata utuh.
// Cocok bila ` term ` ada di `hay`; atau, untuk term >= 4 huruf, bila ` term` (awalan kata) ada. Term kosong -> false.
/**
 * Cek apakah `term` muncul sebagai kata utuh di `hay` (hay sudah dinormalisasi).
 * Token >= 4 huruf juga cocok sebagai awalan kata (engineer ~ engineers).
 */
export function hasTerm(hay: string, term: string): boolean {
  const h = ` ${hay} `.replace(/[./]/g, (m) => ` ${m} `)  // bungkus `hay` dengan spasi lalu jadikan `.` dan `/` kata sendiri (`$&` setara `m` = karakter yang cocok)
  const t = term.replace(/[./]/g, (m) => ` ${m} `).replace(/\s+/g, ' ').trim()  // perlakuan sama untuk `term`, rapatkan spasi, lalu trim
  if (!t) return false  // istilah kosong tidak pernah cocok
  if (h.includes(` ${t} `)) return true  // cocok sebagai kata utuh (dikelilingi spasi)
  return t.length >= 4 && h.includes(` ${t}`)  // istilah 4 huruf atau lebih boleh cocok sebagai awalan kata (mis. "engineer" cocok dengan "engineering")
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
  engineer: ['developer', 'programmer'],  // "engineer" juga cocok dengan judul "developer" atau "programmer"
  developer: ['programmer', 'software engineer'],  // "developer" juga cocok dengan "programmer" dan "software engineer"
  programmer: ['developer', 'software engineer'],  // "programmer" juga cocok dengan "developer" dan "software engineer"
  intern: ['magang'],  // padanan Inggris-Indonesia: intern <-> magang
  magang: ['intern'],  // magang <-> intern
  qa: ['sdet', 'tester', 'test engineer', 'test automation', 'software quality engineer', 'engineer in test', 'penguji perangkat lunak'],  // "qa" mencakup sebutan peran penguji perangkat lunak lain
  tester: ['qa', 'sdet', 'test engineer', 'software quality engineer', 'engineer in test'],  // "tester" mencakup sebutan QA lain
  sdet: ['qa', 'tester', 'test engineer', 'engineer in test'],  // "sdet" (Software Development Engineer in Test) mencakup sebutan QA lain
  testing: ['qa', 'tester', 'test engineer'],  // "testing" mencakup sebutan QA lain
  // Padanan Indonesia untuk kata jabatan yang paling sering diketik: pengguna menulis "Staf Admin" atau "Data Analyst",
  // lowongan Indonesia menulis "Admin Staff" atau "Analis Data".
  analyst: ['analis'],
  analis: ['analyst'],  // analis -> analyst
  accountant: ['akuntan'],  // accountant -> akuntan
  akuntan: ['accountant'],  // akuntan -> accountant
  designer: ['desainer'],  // designer -> desainer
  desainer: ['designer'],  // desainer -> designer
  manager: ['manajer'],  // manager -> manajer
  manajer: ['manager'],  // manajer -> manager
  staff: ['staf'],  // staff -> staf
  staf: ['staff'],  // staf -> staff
}

// Aturan pembatal sinonim: bila judul memuat pola tertentu, sinonim itu TIDAK dipakai. Contoh: sinonim "tester" dibatalkan untuk "penetration tester" (peran keamanan, bukan QA). `RegExp` di sini berupa literal regex; `\b` = batas kata; `(er|ers|ing)` = alternatif akhiran.
/**
 * Sinonim yang dibatalkan oleh konteks judul. "Penetration Tester" dan "Security Tester" adalah peran keamanan, bukan QA;
 * "Manufacturing/RF/Hardware Test Engineer" menguji perangkat keras (data nyata Axon). Hanya berlaku untuk pencocokan lewat
 * sinonim; kata yang diketik pengguna sendiri tetap cocok apa adanya.
 */
const ALIAS_VETO: Readonly<Record<string, RegExp>> = {
  tester: /\b(penetration|pen|security|red team|ethical|vulnerability)\s+test(er|ers|ing)\b/,  // untuk alias "tester": batalkan bila judulnya penetration tester, security tester, dst. (peran keamanan, bukan QA)
  'test engineer': /\b(manufacturing|electrical|rf|hardware|mechanical|field operations|production|environmental|calibration|wafer|chip|silicon)\b/,  // untuk alias "test engineer": batalkan bila judulnya teknik manufaktur atau perangkat keras (bukan QA perangkat lunak)
}

// (Penjelasan tambahan.) Menyatukan penulisan majemuk: "back-end"/"back end" -> "backend", "front end" -> "frontend", "full-stack" -> "fullstack", "quality assurance" -> "qa". `[\s-]` = satu spasi atau tanda hubung; `\b` = batas kata.
/** Samakan penulisan majemuk yang lazim di judul lowongan (sudah dinormalisasi): back-end, full stack, quality assurance. */
function canonicalKeywordText(normalized: string): string {
  return normalized  // mulai dari teks yang sudah dinormalisasi
    .replace(/\bback[\s-]end\b/g, 'backend')  // "back-end" atau "back end" jadi "backend" (`[\s-]` = satu spasi atau tanda hubung)
    .replace(/\bfront[\s-]end\b/g, 'frontend')  // "front end" jadi "frontend"
    .replace(/\bfull[\s-]stack\b/g, 'fullstack')  // "full stack" jadi "fullstack"
    .replace(/\bquality assurance\b/g, 'qa')  // "quality assurance" jadi "qa"
}

// Memecah teks menjadi kata dengan pemisah spasi, titik, garis miring, atau tanda hubung. `.filter(Boolean)` membuang string kosong.
const matchWords = (s: string): string[] => s.split(/[\s./-]+/).filter(Boolean)  // pecah teks per spasi, titik, garis miring, atau tanda hubung lalu buang string kosong

// (Penjelasan tambahan.) Langkah: sama persis -> true. Selain itu tentukan yang pendek dan panjang (destructuring array dengan ternary). True bila kata pendek >= 4 huruf, kata panjang berawalan kata pendek, dan sisanya (akhiran) ada di `WORD_SUFFIXES`.
// Contoh: engineer/engineering tidak cocok (akhiran "ing" ada tetapi "engineer"+"ing" = "engineering", jadi sisa "ing" -> true), intern/international tidak cocok (sisa "national" tidak diizinkan).
/** Kata teks `word` setara dengan kata kueri `term`: sama persis, atau beda akhiran umum (engineer ~ engineering). */
function sameWord(word: string, term: string): boolean {
  if (word === term) return true  // kata sama persis: langsung cocok
  const [short, long] = word.length <= term.length ? [word, term] : [term, word]  // tentukan kata pendek dan panjang (destructuring); bandingkan panjangnya dengan ternary
  return short.length >= 4 && long.startsWith(short) && WORD_SUFFIXES.has(long.slice(short.length))  // cocok bila yang pendek minimal 4 huruf, yang panjang diawali yang pendek, dan sisanya akhiran umum (s, ing, ship, dst.)
}

// (Penjelasan tambahan.) Mencari kunci `WORD_ALIASES` yang sama dengan `term` (termasuk bentuk berakhiran) lalu mengembalikan `[term, ...sinonim]`; tanpa kecocokan hanya `[term]`.
/** Kata kueri beserta sinonimnya; bentuk berakhiran ikut ("engineering" memakai entri "engineer"). */
function aliasesOf(term: string): readonly string[] {
  const key = Object.keys(WORD_ALIASES).find((k) => sameWord(k, term))  // cari kunci kamus alias yang sama dengan `term` (termasuk bentuk berakhiran); `find` mengembalikan kunci pertama atau undefined
  return key ? [term, ...WORD_ALIASES[key]] : [term]  // ada: kembalikan istilah itu ditambah sinonimnya; tidak ada: hanya istilah itu sendiri
}

// (Penjelasan tambahan.) Apakah daftar kata `words` memuat `term` atau salah satu sinonimnya sebagai urutan kata berurutan (frasa).
// Langkah: untuk tiap alternatif (`term` dan sinonim), pecah menjadi kata `parts`; geser jendela sepanjang `parts` di atas `words`; semua kata di jendela harus `sameWord` dengan padanannya.
// Khusus sinonim, kata teks harus sama persis atau LEBIH PANJANG dari kata sinonim (sinonim "tester" tidak boleh cocok dengan "test"). Bila sinonim terkena `ALIAS_VETO`, hentikan jendela itu (`break`). `joined ??= ...` membuat teks gabungan hanya sekali (malas).
/** Teks (sudah dinormalisasi dan dipecah per kata) memuat `term` atau salah satu sinonimnya. */
function wordsHaveTerm(words: readonly string[], term: string): boolean {
  let joined: string | null = null  // gabungan semua kata (malas dihitung; diisi hanya saat dibutuhkan lewat `??=`)
  for (const alt of aliasesOf(term)) {  // coba istilah asli lalu tiap sinonimnya
    const parts = matchWords(alt)  // pecah alternatif menjadi kata-kata (frasa bisa lebih dari satu kata)
    if (parts.length === 0) continue  // alternatif kosong dilewati
    const isAlias = alt !== term  // benar bila yang dicoba adalah sinonim, bukan istilah asli
    for (let i = 0; i + parts.length <= words.length; i++) {  // geser jendela sepanjang frasa di atas daftar kata
      // Sinonim hanya cocok dengan kata yang sama panjang atau lebih panjang: alias "tester" tidak boleh cocok dengan kata "test"
      // lewat aturan akhiran (judul "Manufacturing Test Engineer" dulu lolos untuk kueri "QA").
      if (!parts.every((p, k) => (isAlias ? words[i + k] === p || (words[i + k].length > p.length && sameWord(words[i + k], p)) : sameWord(words[i + k], p)))) continue
      if (isAlias && ALIAS_VETO[alt]) {  // aturan pembatal hanya untuk sinonim yang punya entri di `ALIAS_VETO`
        joined ??= words.join(' ')  // gabungkan semua kata jadi satu kalimat; `??=` mengisi hanya bila masih null
        if (ALIAS_VETO[alt].test(joined)) break  // judul memuat pola pembatal: sinonim ini tidak dipakai, keluar dari loop jendela
      }
      return true  // seluruh kata frasa cocok: istilah ada di judul
    }
  }
  return false  // tidak ada alternatif yang cocok
}

// (Penjelasan tambahan.) Urutan: normalisasi -> samakan penulisan majemuk -> tokenisasi -> buang duplikat (`new Set`) -> kembali jadi array lewat spread `[...set]`.
/** Token kata kunci untuk pencocokan: tanpa duplikat, penulisan majemuk disamakan, stopword dibuang. */
export function keywordTokens(keywords: unknown): string[] {
  return [...new Set(tokenize(canonicalKeywordText(normalizeText(keywords))))]  // normalkan, samakan penulisan majemuk, pecah jadi token, buang duplikat lewat `Set`, ubah kembali jadi array dengan spread
}

// Teks apa pun -> daftar kata siap dicocokkan (normalisasi, penyatuan majemuk, pemecahan).
const textWords = (s: unknown): string[] => matchWords(canonicalKeywordText(normalizeText(s)))  // teks apa pun -> kata siap cocok: normalisasi, samakan majemuk, lalu pecah

// (Penjelasan tambahan.) Menghitung berapa token yang cocok di judul (`title`) dan di judul ATAU deskripsi (`any`). Deskripsi hanya dibaca bila `withDescription` benar (bawaan true) karena deskripsi panjang dan mahal dipecah. Token yang cocok di judul tidak dihitung lagi di deskripsi.
/**
 * Banyak token kueri yang cocok di judul, dan di judul atau deskripsi. Deskripsi hanya dibaca bila `withDescription`
 * (deskripsi panjang, dan pencocokan judul saja sering sudah cukup untuk memutuskan).
 */
function keywordHits(
  job: { title?: string; description?: string },  // lowongan yang dinilai (hanya judul dan deskripsi yang dipakai)
  tokens: readonly string[],  // token kata kunci yang dicari
  withDescription = true,  // bila false, deskripsi tidak dibaca (untuk sumber tanpa deskripsi)
): { title: number; any: number } {  // hasil: jumlah token cocok di judul dan di judul-atau-deskripsi
  const title = textWords(job.title)  // kata-kata judul
  const desc = withDescription ? textWords(job.description) : []  // kata-kata deskripsi, atau daftar kosong bila tidak dipakai
  let inTitle = 0  // cacah token yang ada di judul
  let inAny = 0  // cacah token yang ada di judul ATAU deskripsi
  for (const t of tokens) {  // periksa tiap token satu per satu
    if (wordsHaveTerm(title, t)) {  // token ada di judul
      inTitle++  // hitung di judul
      inAny++  // judul juga termasuk "di mana saja", jadi ikut dihitung
    } else if (withDescription && wordsHaveTerm(desc, t)) inAny++  // bila tidak di judul tetapi ada di deskripsi, hitung hanya di "mana saja"
  }
  return { title: inTitle, any: inAny }  // kembalikan kedua cacah
}

// Hasil penilaian satu lowongan: lihat keterangan tiap properti di bawah.
/** Hasil penilaian kata kunci satu lowongan (lihat keywordScore). */
export interface KeywordScore {
  /** 0-100: bobot token yang cocok (judul 3, deskripsi 1) dibagi bobot maksimum seluruh token. */
  score: number  // skor 0 sampai 100
  /** Jumlah token kueri yang cocok di judul atau deskripsi. */
  matched: number  // jumlah token yang cocok
  /** Jumlah token kueri bermakna (tanpa stopword dan token 1 huruf). */
  total: number  // jumlah token bermakna
  /** True bila SEMUA token cocok. Kueri tanpa token bermakna dianggap true supaya semua lowongan setara. */
  all: boolean  // true bila semua token cocok
}

// (Penjelasan tambahan.) Rumus: `got = jumlahCocokJudul * 3 + (jumlahCocokApaPun - jumlahCocokJudul)` (judul bobot 3, hanya-deskripsi bobot 1); `score = got / (jumlahToken * 3) * 100`, dibulatkan dua desimal lewat `Math.round(x * 10000) / 100`.
// Tanpa token bermakna: skor 0 dan `all: true` agar semua lowongan setara.
/**
 * Nilai relevansi kata kunci untuk pengurutan. Kueri dari profil ("Data Analyst SQL Python Tableau") jarang
 * muncul utuh di satu lowongan, jadi kecocokan sebagian tetap dihitung: token di judul berbobot 3, di deskripsi 1,
 * dengan bobot yang sama seperti relevanceScore. Stopword dan token 1 huruf diabaikan oleh tokenize.
 */
export function keywordScore(job: { title?: string; description?: string }, keywords?: string): KeywordScore {
  const tokens = keywordTokens(keywords)  // ubah kata kunci jadi token bermakna
  if (tokens.length === 0) return { score: 0, matched: 0, total: 0, all: true }  // kueri tanpa token: skor 0 dan `all: true` supaya semua lowongan setara
  const { title, any } = keywordHits(job, tokens)  // hitung kecocokan di judul (`title`) dan di mana saja (`any`)
  const got = title * 3 + (any - title)  // bobot: kecocokan di judul bernilai 3, hanya di deskripsi bernilai 1
  return {
    score: Math.round((got / (tokens.length * 3)) * 10000) / 100,  // persentase = got / bobot maksimum (tiap token 3), dibulatkan 2 desimal (`Math.round(x*10000)/100`)
    matched: any,  // jumlah token yang cocok
    total: tokens.length,  // jumlah token total
    all: any === tokens.length,  // true bila semua token cocok
  }
}

// (Penjelasan tambahan.) Pembanding untuk `Array.sort`: `Number(b.all) - Number(a.all)` mengutamakan yang cocok semua token (true = 1); bila sama (hasil 0, nilai "falsy"), operator `||` jatuh ke selisih skor `b.score - a.score` (urut menurun).
/** Pembanding urutan menurun: lowongan yang cocok dengan SEMUA token dulu, lalu skor bobot (judul > deskripsi). */
export function compareKeywordScore(a: Pick<KeywordScore, 'all' | 'score'>, b: Pick<KeywordScore, 'all' | 'score'>): number {
  return Number(b.all) - Number(a.all) || b.score - a.score  // `Number(true)` = 1: yang cocok semua dulu; bila sama (selisih 0, falsy), `||` jatuh ke selisih skor (menurun)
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
  const role = tokens.filter((t) => !MODIFIER_TOKENS.has(t))  // buang kata penentu jenjang (intern, senior, remote, dst.) sehingga tinggal kata jabatan inti
  return role.length > 0 ? role : [...tokens]  // bila semua token adalah penentu, pakai semuanya agar kueri tidak jadi kosong
}

// (Penjelasan tambahan.) Versi hanya-judul untuk sumber yang daftar lowongannya tidak menyertakan deskripsi (Greenhouse). Mode 'relevance': minimal satu token cocok di judul. Mode 'title': semua token jabatan cocok di judul bila <= 3 kata, selain itu cukup satu.
/**
 * Prasaring judul untuk sumber yang daftar lowongannya hanya memuat judul (Greenhouse): lolos bila judul sudah
 * memenuhi bagian syarat matchesKeywords yang bisa dinilai tanpa deskripsi. Mode 'title' tidak pernah lebih ketat
 * dari matchesKeywords. Mode 'relevance' sengaja lebih ketat: daftar Greenhouse tidak memuat deskripsi, jadi
 * lowongan yang hanya cocok lewat deskripsi tidak terjangkau tanpa mengunduh semua deskripsi (4-10 MB per papan).
 */
export function matchesTitleKeywords(title: string | undefined, keywords?: string, mode: KeywordMode = 'title'): boolean {
  const tokens = keywordTokens(keywords)  // ubah kata kunci jadi token bermakna
  if (tokens.length === 0) return true  // kueri tanpa token: semua judul lolos
  if (mode === 'relevance') return keywordHits({ title }, tokens, false).title >= 1  // mode 'relevance': cukup satu token cocok di judul
  const required = requiredKeywordTokens(tokens)  // kata jabatan inti (tanpa penentu jenjang)
  const { title: hits } = keywordHits({ title }, required, false)  // hitung cocok di judul untuk token inti (`title: hits` mengganti nama properti)
  if (required.length > MAX_TITLE_ONLY_TOKENS) return hits >= 1  // kueri panjang (> 3 token): cukup satu cocok
  return hits === required.length  // kueri pendek: semua token inti wajib cocok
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
  const tokens = keywordTokens(keywords)  // ubah kata kunci jadi token bermakna
  if (tokens.length === 0) return true  // kueri tanpa token: semua lowongan lolos
  if (mode === 'relevance') return keywordHits(job, tokens).any > 0  // mode 'relevance': lolos bila ada satu token cocok di judul atau deskripsi
  const required = requiredKeywordTokens(tokens)  // kata jabatan inti
  const titleOnly = keywordHits(job, required, false)  // hitungan hanya di judul
  if (required.length <= MAX_TITLE_ONLY_TOKENS) return titleOnly.title === required.length  // kueri pendek (maksimal 3): semua token inti harus ada di judul
  if (titleOnly.title < 1) return false  // kueri panjang: minimal satu token harus ada di judul
  return keywordHits(job, required).any >= Math.ceil(required.length / 2)  // dan setidaknya separuh token (dibulatkan ke atas) ada di judul atau deskripsi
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
  if (!normalizeText(job.title) && !normalizeText(job.description)) return true  // lowongan tanpa judul dan deskripsi tidak ada dasar penilaian: lolos
  return matchesKeywords(job, keywords, mode)  // selain itu pakai aturan `matchesKeywords`
}

// Kamus alias lokasi: kunci = nama yang diketik pengguna, nilai = semua penulisan yang dianggap sama pada teks lowongan. Dilengkapi oleh kode di bawah (loop yang mengisi alias singkatan kota). `Record<string, string[]>` = kamus teks ke array teks.
/** Sinonim lokasi Indonesia yang umum dipakai portal. */
const LOCATION_ALIASES: Record<string, string[]> = {
  indonesia: ['indonesia', 'jakarta', 'bandung', 'surabaya', 'yogyakarta', 'jogja', 'semarang', 'medan',  // "indonesia" mencakup kota-kota besar Indonesia (pencarian "Indonesia" cocok dengan lowongan di kota mana pun)
    'bali', 'denpasar', 'tangerang', 'bekasi', 'depok', 'bogor', 'makassar', 'malang', 'batam', 'balikpapan'],  // lanjutan daftar kota untuk "indonesia"
  jakarta: ['jakarta', 'dki jakarta', 'south jakarta', 'jakarta selatan', 'central jakarta', 'jakarta pusat',  // "jakarta" mencakup semua wilayah administratif Jakarta dalam bahasa Indonesia dan Inggris
    'jakarta barat', 'jakarta timur', 'jakarta utara', 'west jakarta', 'north jakarta', 'east jakarta'],  // lanjutan daftar wilayah Jakarta
  yogyakarta: ['yogyakarta', 'jogja', 'jogjakarta', 'diy', 'daerah istimewa yogyakarta', 'sleman', 'bantul'],  // "yogyakarta" mencakup Jogja, DIY, Sleman, dan Bantul
}

// Grup singkatan kota yang setara (mis. 'jaksel' = 'jakarta selatan' = 'south jakarta'). `string[][]` = array berisi array teks.
// Singkatan kota yang lazim diketik pengguna, selaras dengan LOCATION_ALIAS_GROUPS di frontend (jobFilters.ts).
// Tiap anggota grup dipakai sebagai kunci: mencari salah satunya mencocokkan semua anggota lain (dua arah).
const LOCATION_ALIAS_GROUPS: string[][] = [
  ['jaksel', 'jakarta selatan', 'south jakarta'],  // jaksel = Jakarta Selatan = South Jakarta
  ['jakpus', 'jakarta pusat', 'central jakarta'],  // jakpus = Jakarta Pusat = Central Jakarta
  ['jakbar', 'jakarta barat', 'west jakarta'],  // jakbar = Jakarta Barat = West Jakarta
  ['jaktim', 'jakarta timur', 'east jakarta'],  // jaktim = Jakarta Timur = East Jakarta
  ['jakut', 'jakarta utara', 'north jakarta'],  // jakut = Jakarta Utara = North Jakarta
  ['sby', 'surabaya'],  // sby = Surabaya
  ['bdg', 'bandung'],  // bdg = Bandung
  ['smg', 'semarang'],  // smg = Semarang
  ['solo', 'surakarta'],  // Solo = Surakarta
]
// Dua loop `for...of` bersarang tanpa kurung kurawal: setiap anggota grup dijadikan kunci kamus yang menunjuk ke grup yang sama, sehingga mencari salah satunya mencocokkan semua anggota (dua arah).
for (const group of LOCATION_ALIAS_GROUPS) for (const key of group) LOCATION_ALIASES[key] = group
// Penulisan lain untuk Yogyakarta dan payung satu arah: "jabodetabek" mencakup kelima kotanya,
// tetapi mencari "bogor" tidak ikut mencocokkan lowongan Jakarta.
for (const key of ['jogja', 'jogjakarta', 'diy', 'daerah istimewa yogyakarta']) LOCATION_ALIASES[key] = LOCATION_ALIASES.yogyakarta
LOCATION_ALIASES.jabodetabek = ['jabodetabek', 'jakarta', 'bogor', 'depok', 'tangerang', 'bekasi']  // payung satu arah: mencari "jabodetabek" mencocokkan lima kota; sebaliknya mencari "bogor" tidak mencocokkan Jakarta
// Lowongan yang menulis lokasi dengan singkatan juga ikut cocok saat mencari "jakarta".
LOCATION_ALIASES.jakarta.push('jaksel', 'jakpus', 'jakbar', 'jaktim', 'jakut')

// Kumpulan semua nama tempat Indonesia yang dikenal: kunci kamus digabung dengan semua nilai (`.flat()` meratakan array bersarang). Dipakai untuk mengenali apakah lokasi pengguna menyebut kota Indonesia.
// Semua nama tempat Indonesia yang dikenal alias di atas (kunci maupun anggota daftar), untuk mengenali
// daftar lokasi pengguna yang berisi kota Indonesia (lihat splitLocations dan matchesLocation).
const INDONESIAN_PLACES = new Set<string>([...Object.keys(LOCATION_ALIASES), ...Object.values(LOCATION_ALIASES).flat()])

// Kata pengisi yang boleh menyertai "Indonesia" pada lokasi tingkat negara tanpa mengubah artinya.
// Kata yang boleh menyertai "Indonesia" pada lokasi tingkat negara: "Indonesia", "Remote, Indonesia", "Indonesia (Hybrid)".
const COUNTRY_LEVEL_FILLER = new Set([
  'remote', 'hybrid', 'wfh', 'onsite', 'on', 'site', 'nationwide', 'seluruh', 'republic', 'republik', 'of',  // kata lokasi yang boleh menyertai "Indonesia" tanpa mengubah artinya (remote, hybrid, wfh, dst.)
  'work', 'from', 'home',  // lanjutan kata pengisi ("work from home")
])

// (Penjelasan tambahan.) Pecah menurut karakter non-alfanumerik (regex `[^a-z0-9]+`); true bila ada kata 'indonesia' dan SEMUA kata lain hanya 'indonesia' atau pengisi.
/** Lokasi lowongan hanya menyebut negara (tanpa kota), mis. "Indonesia" atau "Remote, Indonesia". Masukan sudah dinormalisasi. */
function isCountryLevelLocation(loc: string): boolean {
  const words = loc.split(/[^a-z0-9]+/).filter(Boolean)  // pecah lokasi per karakter non-alfanumerik, buang string kosong
  return words.includes('indonesia') && words.every((w) => w === 'indonesia' || COUNTRY_LEVEL_FILLER.has(w))  // true bila ada kata "indonesia" dan semua kata lain hanya "indonesia" atau kata pengisi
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
  // Bila ada lebih dari satu tempat dan salah satunya kota Indonesia selain "indonesia" sendiri, ...
  if (places.length > 1 && places.some((p) => p !== 'indonesia' && INDONESIAN_PLACES.has(p))) {
    return places.filter((p) => p !== 'indonesia')  // ... buang kata "indonesia" (kota yang disebut sudah lebih spesifik, jadi "indonesia" jangan meloloskan semua kota)
  }
  return places  // kasus biasa: kembalikan daftar tempat apa adanya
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
  'remote', 'remotely', 'wfh', 'work', 'from', 'home', 'anywhere', 'worldwide', 'global', 'globally', 'everywhere', 'international',  // penanda remote dan kata umum yang tidak menyebut tempat
  'fully', 'flexible', 'distributed', 'virtual', 'location', 'locations', 'any', 'all', 'open', 'to', 'in', 'or', 'and', 'the', 'of',  // kata penghubung dan kata umum lain
  'a', 'for', 'only', 'based', 'first', 'time', 'zone', 'timezone', 'timezones', 'country', 'countries', 'region', 'regions',  // kata zona waktu dan wilayah umum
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
  const words = normalizeText(jobLocation).split(/[^a-z0-9]+/).filter(Boolean)  // pecah lokasi lowongan jadi kata alfanumerik
  const remote = words.some((w) => REMOTE_MARKERS.has(w)) || (words.includes('work') && words.includes('home'))  // lowongan dianggap remote bila ada penanda remote, atau kata "work" dan "home" sama-sama ada
  if (!remote) return false  // bukan remote: false
  if (words.some((w) => REMOTE_EXCLUSIONS.has(w))) return false  // ada kata pengecualian ("anywhere except US"): terbatas, jadi false
  if (words.some((w) => REMOTE_OPEN_REGIONS.has(w) || INDONESIAN_PLACES.has(w))) return true  // menyebut wilayah terbuka (APAC, global) atau tempat Indonesia: true
  return words.every((w) => REMOTE_NEUTRAL.has(w))  // true bila semua kata hanya kata netral; kata lain dianggap batasan wilayah (mis. "Remote - US")
}

// (Penjelasan tambahan.) Tempat yang diminta 'remote' memakai `isRemoteFriendlyLocation`; selain itu ambil daftar alias tempat (atau tempat itu sendiri) dan cocok bila salah satunya muncul sebagai term di lokasi lowongan (`hasTerm`). `Object.hasOwn` mencegah nama seperti "constructor" membaca properti bawaan objek.
/** Cocokkan satu tempat (sudah dinormalisasi) dengan lokasi lowongan yang sudah dinormalisasi. */
function matchesPlace(loc: string, place: string): boolean {
  // "Remote" berarti remote yang bisa diambil dari Indonesia, bukan sekadar teks yang memuat kata remote.
  if (REMOTE_PLACE_WORDS.has(place)) return isRemoteFriendlyLocation(loc)
  // hasOwn: kueri seperti "constructor" atau "toString" tidak boleh membaca properti bawaan Object.
  const candidates = Object.hasOwn(LOCATION_ALIASES, place) ? LOCATION_ALIASES[place] : [place]
  return candidates.some((c) => hasTerm(loc, c))  // cocok bila salah satu kandidat ada sebagai kata di lokasi lowongan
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
  const places = splitLocations(wanted)  // pecah lokasi yang diminta jadi daftar tempat bersih
  if (places.length === 0) return true  // tanpa tempat diminta: semua lowongan lolos
  const loc = normalizeText(jobLocation)  // normalkan lokasi lowongan
  if (places.some((p) => matchesPlace(loc, p))) return true  // lolos bila salah satu tempat yang diminta cocok
  return places.length > 1 && places.some((p) => INDONESIAN_PLACES.has(p)) && isCountryLevelLocation(loc)  // lolos juga bila pengguna menyebut beberapa tempat termasuk kota Indonesia dan lowongan hanya menulis "Indonesia"
}

// (Penjelasan tambahan.) Generics `<T>`: bekerja untuk tipe item apa pun; `locationOf` = fungsi yang mengambil teks lokasi dari item. Kembalian: `kept` (lolos), `dropped` (jumlah tidak lolos), `samples` (maksimal 4 contoh lokasi unik yang tersaring, untuk petunjuk ke pengguna).
// STATUS UAT-022: SELESAI | unit+integrasi LOLOS (mcp/__tests__/search-relevance-g6.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs Cari lowongan baru: "QA intern" Dealls 5 dari 5 kartu QA; "QA Engineer" Remote Greenhouse 0 hasil dengan petunjuk lokasi, bukti vault 51) | BEKU: jangan ubah
/**
 * Pisahkan lowongan yang sudah lolos kata kunci menjadi yang cocok lokasi dan yang tidak. Klien ATS memakainya supaya
 * jumlah lowongan "cocok kata kunci tetapi di luar lokasi" ikut dilaporkan (data.droppedByLocation) dan pengguna yang mendapat
 * 0 hasil tahu apa yang terbuang (lihat buildSearchHints). Contoh lokasi paling banyak 4, tanpa duplikat.
 */
export function partitionByLocation<T>(
  items: readonly T[],  // daftar item yang disaring
  locationOf: (item: T) => string | undefined,  // fungsi pengambil teks lokasi dari item
  wanted?: string,  // lokasi yang diminta pengguna (bisa kosong)
): { kept: T[]; dropped: number; samples: string[] } {  // kembalian: item lolos, jumlah yang dibuang, dan maksimal 4 contoh lokasi yang dibuang
  const kept: T[] = []  // item yang lolos
  const samples = new Set<string>()  // contoh lokasi yang dibuang (maksimal 4, tanpa duplikat lewat `Set`)
  let dropped = 0  // jumlah item dibuang
  for (const item of items) {  // periksa tiap item
    const loc = locationOf(item)  // ambil teks lokasi item
    if (matchesLocation(loc, wanted)) {  // lokasi cocok dengan permintaan
      kept.push(item)  // simpan item
      continue  // lanjut ke item berikutnya
    }
    dropped++  // tidak cocok: tambah hitungan dibuang
    const text = (loc ?? '').trim()  // rapikan teks lokasi untuk contoh
    if (text && samples.size < 4) samples.add(text)  // simpan contoh bila belum ada 4
  }
  return { kept, dropped, samples: [...samples] }  // kembalikan hasil; `[...samples]` mengubah Set jadi array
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
  job: { title?: string; description?: string },  // lowongan yang dinilai
  keywords?: string,  // kata kunci
  skills: string[] = [],  // daftar skill pengguna (bawaan kosong)
): { score: number; matchedKeywords: string[]; matchedSkills: string[]; maxWeight: number } {  // kembalian: skor 0-100, kata kunci dan skill yang cocok, bobot maksimum
  const title = normalizeText(job.title)  // judul ternormalisasi
  const desc = normalizeText(job.description)  // deskripsi ternormalisasi
  const kw = [...new Set(tokenize(keywords))]  // token kata kunci unik
  const sk = [...new Set(skills.map((s) => normalizeText(s)).filter((s) => s.length > 1))]  // skill unik, minimal 2 huruf

  let max = 0  // bobot maksimum yang mungkin
  let got = 0  // bobot yang diperoleh
  const matchedKeywords: string[] = []  // kata kunci yang cocok
  const matchedSkills: string[] = []  // skill yang cocok

  for (const t of kw) {  // tiap kata kunci
    max += 3  // bobot maksimum bertambah 3
    if (hasTerm(title, t)) { got += 3; matchedKeywords.push(t) }  // ada di judul: bobot 3
    else if (hasTerm(desc, t)) { got += 1; matchedKeywords.push(t) }  // hanya di deskripsi: bobot 1
  }
  for (const s of sk) {  // tiap skill
    max += 2  // bobot maksimum bertambah 2
    if (hasTerm(title, s) || hasTerm(desc, s)) {  // skill ada di judul atau deskripsi
      got += 2  // bobot 2
      matchedSkills.push(s)  // catat skill cocok
    }
  }
  const score = max === 0 ? 0 : Math.round((got / max) * 100)  // persentase dibulatkan; bobot maksimum 0 berarti skor 0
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
  if (!(r.maxWeight > 0) || !Number.isFinite(r.score)) return null  // tanpa dasar penilaian (bobot maksimum bukan angka positif) atau skor bukan angka sah: null
  return Math.min(100, Math.max(0, Math.round(r.score)))  // bulatkan lalu jepit ke rentang 0..100
}

// (Penjelasan tambahan.) Urutan pemeriksaan penting: intern -> junior -> lead -> senior -> mid. Regex `\b(...)\b` memeriksa kata utuh; `jr\.?` = "jr" dengan titik opsional. Judul "Senior Manager" jatuh ke 'lead' karena 'manager' diperiksa sebelum 'senior'.
/**
 * Tingkat pengalaman yang TERTULIS di judul/deskripsi (intern, junior, lead, senior, atau mid-level eksplisit),
 * atau null bila tidak ada petunjuk. Dipakai untuk membedakan "diketahui" dari tebakan bawaan 'mid'.
 */
export function detectExperienceLevel(title: string, content = ''): string | null {
  const text = `${title} ${content}`.toLowerCase()  // gabung judul dan isi, huruf kecil
  if (/\b(intern|internship|magang)\b/.test(text)) return 'intern'  // intern atau magang
  if (/\b(junior|jr\.?|fresh graduate|entry)\b/.test(text)) return 'junior'  // junior, jr, fresh graduate, entry
  if (/\b(principal|lead|head|manager)\b/.test(text)) return 'lead'  // principal, lead, head, manager
  if (/\b(senior|sr\.?)\b/.test(text)) return 'senior'  // senior, sr
  if (/\b(mid[\s-]?level|middle[\s-]?level)\b/.test(text)) return 'mid'  // mid-level atau middle-level
  return null  // tidak ada petunjuk
}

// (Penjelasan tambahan.) `??` memakai 'mid' hanya bila hasil deteksi null.
/** Tebak tingkat pengalaman dari judul/deskripsi. */
export function guessExperienceLevel(title: string, content = ''): string {
  return detectExperienceLevel(title, content) ?? 'mid'  // bila tidak terdeteksi (null), pakai bawaan 'mid'
}

// (Penjelasan tambahan.) Mengembalikan dua kolom sekaligus: nilai (bawaan 'mid') dan flag apakah nilai itu benar-benar terbaca dari teks (`detected !== null`).
/**
 * Kolom tingkat pengalaman untuk JobPosting: nilai tetap berupa tebakan ('mid' bila tanpa petunjuk) supaya kolom
 * enum tabel jobs tidak berubah, ditambah penanda `experience_level_known` untuk filter pengguna.
 */
export function experienceFields(title: string, content = ''): { experience_level: string; experience_level_known: boolean } {
  const detected = detectExperienceLevel(title, content)  // hasil deteksi (bisa null)
  return { experience_level: detected ?? 'mid', experience_level_known: detected !== null }  // nilai (bawaan 'mid') plus flag apakah terbaca dari teks
}

// Regex penanda on-site: "on-site", "onsite", "in-office", "work from office", "wfo", "di kantor". `[\s-]?` = spasi atau tanda hubung opsional.
const ONSITE_HINT = /\bon[\s-]?site\b|\bonsite\b|\bin[\s-]office\b|\bwork from office\b|\bwfo\b|\bdi kantor\b/

// (Penjelasan tambahan.) Parameter sisa `...hints` menerima sebanyak apa pun petunjuk (teks, boolean, atau kosong). Boolean true dianggap kata 'remote'. Semua petunjuk digabung, dikecilkan, lalu diperiksa berurutan: hybrid, remote (termasuk "work from home" dan "wfh"), on-site; selain itu null.
/**
 * Tipe kerja yang TERTULIS pada petunjuk ('hybrid', 'remote', atau 'on-site' eksplisit), atau null bila tidak ada
 * petunjuk. Urutan prioritas sama dengan normalizeWorkType: hybrid, lalu remote, lalu on-site.
 */
export function detectWorkType(...hints: Array<string | boolean | undefined | null>): 'on-site' | 'hybrid' | 'remote' | null {
  const text = hints.map((h) => (typeof h === 'boolean' ? (h ? 'remote' : '') : h ?? '')).join(' ').toLowerCase()  // gabung semua petunjuk jadi satu teks; boolean true dianggap kata 'remote'
  if (text.includes('hybrid')) return 'hybrid'  // memuat "hybrid": hybrid
  if (text.includes('remote') || text.includes('work from home') || text.includes('wfh')) return 'remote'  // memuat remote, work from home, atau wfh: remote
  if (ONSITE_HINT.test(text)) return 'on-site'  // cocok pola on-site: on-site
  return null  // tidak ada petunjuk: null
}

// (Penjelasan tambahan.) Selalu mengembalikan salah satu dari tiga nilai enum tabel jobs; tanpa petunjuk 'on-site'.
/** Normalisasi tipe kerja ke enum tabel jobs: 'on-site' | 'hybrid' | 'remote'. Tanpa petunjuk bernilai 'on-site'. */
export function normalizeWorkType(...hints: Array<string | boolean | undefined | null>): 'on-site' | 'hybrid' | 'remote' {
  return detectWorkType(...hints) ?? 'on-site'  // bila tidak terdeteksi, bawaan 'on-site'
}

// (Penjelasan tambahan.) Pola sama dengan `experienceFields`: nilai + flag diketahui.
/**
 * Kolom tipe kerja untuk JobPosting: `work_type` tetap 'on-site' bila tanpa petunjuk (enum tabel jobs tidak berubah),
 * dan `work_type_known` false menandai bahwa nilai itu hanya bawaan, bukan data dari sumber.
 */
export function workTypeFields(...hints: Array<string | boolean | undefined | null>): { work_type: 'on-site' | 'hybrid' | 'remote'; work_type_known: boolean } {
  const detected = detectWorkType(...hints)  // hasil deteksi (bisa null)
  return { work_type: detected ?? 'on-site', work_type_known: detected !== null }  // nilai (bawaan 'on-site') plus flag diketahui
}

// (Penjelasan tambahan.) Pemeriksaan substring berurutan: part -> part-time; contract/kontrak/temporary -> contract; intern/magang -> internship; freelance -> freelance; selain itu full-time. Nilai ini harus sesuai enum tabel jobs.
/** Normalisasi tipe pekerjaan ke nilai yang diterima tabel jobs. */
export function normalizeJobType(raw?: string | null): string {
  const t = String(raw ?? '').toLowerCase()  // teks mentah huruf kecil
  if (t.includes('part')) return 'part-time'  // mengandung "part": paruh waktu
  if (t.includes('contract') || t.includes('kontrak') || t.includes('temporary')) return 'contract'  // kontrak atau sementara
  if (t.includes('intern') || t.includes('magang')) return 'internship'  // magang
  if (t.includes('freelance')) return 'freelance'  // freelance
  return 'full-time'  // bawaan: penuh waktu
}

// (Penjelasan tambahan.) Memakai regex dengan batas kata (`\b`), bukan substring, supaya "international" tidak dibaca "intern". `[\s_-]?` = spasi, garis bawah, atau tanda hubung opsional; `freelancer?` = "freelance" atau "freelancer".
/**
 * Tipe pekerjaan dari judul saja, dengan batas kata. Dipakai untuk sumber tanpa kolom tipe (Greenhouse).
 * Deskripsi tidak dipakai, karena pencocokan substring pada teks bebas salah membaca "international" atau
 * "internal" sebagai magang dan "partner" sebagai paruh waktu.
 */
export function jobTypeFromTitle(title?: string | null): string {
  const t = String(title ?? '').toLowerCase()  // judul huruf kecil
  if (/\bpart[\s_-]?time\b|\bparuh waktu\b/.test(t)) return 'part-time'  // part-time atau paruh waktu
  if (/\b(contract|contractor|kontrak|temporary)\b/.test(t)) return 'contract'  // contract, kontrak, atau temporary
  if (/\b(intern|interns|internship|magang)\b/.test(t)) return 'internship'  // intern, internship, atau magang
  if (/\bfreelancer?\b/.test(t)) return 'freelance'  // freelance atau freelancer
  return 'full-time'  // bawaan: penuh waktu
}

// Jeda async: `await sleep(500)` menunda 500 ms tanpa memblokir proses (padanan `usleep` yang tidak memblokir). `r` = fungsi resolve Promise yang dipanggil `setTimeout` saat waktu habis.
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))  // `new Promise` + `setTimeout`: Promise selesai setelah `ms` milidetik

// (Penjelasan tambahan.) Jalankan `fn` pada setiap item dengan paling banyak `limit` pekerjaan bersamaan; urutan hasil sama dengan urutan item. Generics `<T, R>` = tipe item dan tipe hasil.
// Cara kerja: sebanyak min(limit, jumlah item) "pekerja" async saling mengambil indeks berikutnya lewat penghitung bersama `next` (aman karena JavaScript satu utas); `Promise.all` menunggu semuanya. Galat satu `fn` menggagalkan seluruhnya. Salinan fungsi serupa ada di api/routes/ai.ts.
/** Jalankan tugas async dengan batas konkurensi. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)  // penampung hasil dengan panjang tetap supaya urutan hasil sama dengan urutan item
  let next = 0  // penghitung indeks bersama yang dipakai semua pekerja
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {  // buat sebanyak min(limit, jumlah item) pekerja (minimal 1)
    while (next < items.length) {  // tiap pekerja mengambil indeks berikutnya selama masih ada item
      const i = next++  // ambil indeks lalu naikkan penghitung (aman karena JavaScript berjalan satu utas)
      out[i] = await fn(items[i])  // jalankan `fn` untuk item itu dan simpan hasil pada posisinya
    }
  })
  await Promise.all(workers)  // tunggu semua pekerja selesai
  return out  // kembalikan hasil sesuai urutan item
}
