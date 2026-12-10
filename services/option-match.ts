/*
 * =====================================================================================================
 * services/option-match.ts  |  PENCOCOKAN JAWABAN KE PILIHAN SELECT/RADIO TANPA MENEBAK
 * =====================================================================================================
 *
 * PERAN FILE
 *   Saat Applify mengisi formulir yang punya daftar pilihan (dropdown atau radio), jawaban pengguna ("Ya", "S1",
 *   "Januari") harus dipetakan ke pilihan yang tertulis di halaman ("Yes", "Bachelor's Degree", "January"). File ini
 *   menyediakan pencocokan yang KETAT: hanya cocok persis, berawalan pada batas kata, atau lewat tabel padanan
 *   Indonesia-Inggris yang pasti. Bila ragu atau ambigu hasilnya null sehingga pengguna ditanya, bukan ditebak.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-planner.ts (POST /api/extension/plan-form di api/routes/extension.ts),
 *   services/form-autofill.service.ts (POST /api/ai/fill-form di api/routes/ai.ts dan jalur kartu persetujuan),
 *   services/notice-period.ts, dan services/degree-facts.ts. Tes: tests/option-match.test.ts,
 *   tests/option-match-alias.test.ts, tests/option-match-question.test.ts. Tidak menyentuh database atau jaringan.
 *
 * ANALOGI LARAVEL
 *   Mirip helper `Str::` untuk pencocokan nilai ke enum: tapi dengan aturan ketat, tanpa fuzzy match.
 *
 * DAFTAR ISI
 *   normalizeOptionText()    menormalkan teks (huruf kecil, spasi rapi, tanda baca akhir dibuang)
 *   isBoundaryChar()         apakah karakter berada di batas kata
 *   ALIAS_GROUPS, ALIASES    tabel padanan Indonesia-Inggris dan indeks pencariannya
 *   questionCore()           bentuk inti teks (tanpa huruf besar, aksen, tanda baca)
 *   stripQuestionPrefix()    membuang awalan pertanyaan dari "<pertanyaan> <pilihan>"
 *   optionAliases()          padanan sebuah jawaban
 *   matchOne()               aturan 1 dan 2 (persis, atau tepat satu berawalan)
 *   matchOptionStrict()      fungsi utama pencocokan
 *   matchOptionForQuestion() pencocokan untuk jawaban/pilihan yang memuat judul pertanyaan
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa "No" tidak cocok dengan "None" atau "Non-binary"?
 *   J: Pencocokan berawalan hanya diterima bila karakter berikutnya adalah batas kata (bukan huruf/angka). Setelah
 *      "no" pada "none" ada huruf "n", jadi ditolak. "Yes" tetap cocok dengan "Yes, I am authorized".
 *   T: Kenapa tidak ada cadangan "pilihan pertama" atau pencocokan "mengandung"?
 *   J: Mengisi pilihan yang salah (mis. gender atau status visa) lebih berbahaya daripada bertanya ke pengguna.
 *      Pemanggil mengosongkan jawaban dengan keyakinan 0 bila hasilnya null.
 *   T: Bagaimana "Sarjana" menjadi "Bachelor"?
 *   J: Lewat ALIAS_GROUPS: kelompok ['s1','sarjana','bachelor',...]. Semua padanan dicoba, dan hanya diterima bila
 *      semuanya menunjuk TEPAT SATU pilihan yang sama.
 */
/**
 * Mencocokkan jawaban dengan daftar pilihan (select/radio) tanpa menebak. Dipakai FormAutofillService dan planner
 * ekstensi, supaya jawaban yang tidak punya pilihan padanan tidak pernah berubah menjadi pilihan lain.
 *
 * Aturan (berurutan):
 *   1. Pilihan yang sama persis sesudah dinormalkan (huruf kecil, spasi dirapikan, tanda baca akhir dibuang).
 *   2. Bila tidak ada, TEPAT SATU pilihan yang berawalan jawaban pada batas kata ("Yes" cocok dengan
 *      "Yes, I am authorized", tetapi "No" tidak cocok dengan "None" atau "Non-binary" karena huruf berikutnya
 *      bukan batas kata).
 *   3. Bila belum cocok, padanan Indonesia-Inggris yang pasti (Ya/Yes, Tidak/No, Pria/Male, nama bulan, dst.) dicoba
 *      dengan aturan 1 dan 2. Diterima hanya bila semua padanan menunjuk TEPAT SATU pilihan (uji JobStreet dan Dealls
 *      25 November 2026: jawaban profil berbahasa Indonesia, pilihan situs berbahasa Inggris, atau sebaliknya).
 *   4. Selain itu null: tidak ada kecocokan, atau ambigu (pilihan ganda yang sama, atau lebih dari satu pilihan
 *      berawalan jawaban). Pemanggil mengosongkan jawabannya dengan keyakinan 0 supaya pengguna ditanya.
 *
 * Tidak ada cadangan "pilihan pertama", tidak ada pencocokan "mengandung", dan tidak ada arah terbalik (jawaban yang
 * lebih panjang dari pilihan).
 */

/**
 * Menormalkan teks pilihan/jawaban agar bisa dibandingkan: String(raw ?? '') (null jadi ''), `normalize('NFKC')`
 * (menyatukan bentuk unicode setara, mis. huruf lebar penuh jadi huruf biasa), huruf kecil, spasi berulang jadi satu,
 * trim, lalu buang tanda baca dan spasi di akhir (`/[.!:;,\s]+$/`). Contoh: "Yes. " -> "yes".
 */
export function normalizeOptionText(raw: unknown): string {
  return String(raw ?? '')  // null atau undefined menjadi teks kosong
    .normalize('NFKC')  // normalisasi Unicode NFKC (bentuk huruf yang ekuivalen disamakan)
    .toLowerCase()  // huruf kecil
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi pinggir
    .replace(/[.!:;,\s]+$/, '')  // buang tanda baca dan spasi di akhir
}

// Batas kata = karakter yang BUKAN huruf atau angka. `\p{L}` = properti unicode "huruf apa pun", `\p{N}` = "angka apa pun"; flag `u` wajib
// agar `\p{...}` dikenali. Dipakai di matchOne agar "no" tidak cocok dengan "none".
const isBoundaryChar = (ch: string): boolean => !/[\p{L}\p{N}]/u.test(ch)

/**
 * Kelompok padanan yang maknanya sama persis. Hanya kata tunggal atau frasa baku; tidak ada sinonim longgar.
 * Bulan memakai nama lengkap dan singkatan tiga huruf.
 */
// Tiap baris = satu kelompok kata bermakna SAMA PERSIS (huruf kecil). Dipakai untuk mencocokkan jawaban Indonesia ke pilihan Inggris
// dan sebaliknya (ya/yes, tidak/no, pria/male, sarjana/bachelor, nama bulan, tipe kerja, ...). Kalau diubah: menambah sinonim longgar
// (mis. "mungkin" dengan "maybe") boleh asal maknanya pasti sama; kelompok yang terlalu longgar membuat jawaban terpetakan salah.
const ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['indonesia', 'indonesian', 'wni'],  // Indonesia
  ['ya', 'yes', 'y'],  // ya
  ['tidak', 'no', 'tdk', 'n'],  // tidak
  ['laki-laki', 'laki laki', 'pria', 'male', 'man'],  // laki-laki
  ['perempuan', 'wanita', 'female', 'woman'],  // perempuan
  ['lainnya', 'lain-lain', 'other', 'others'],  // lainnya
  ['belum', 'not yet'],  // belum
  ['sudah', 'already'],  // sudah
  ['bersedia', 'willing'],  // bersedia
  ['tidak bersedia', 'not willing', 'unwilling'],  // tidak bersedia
  ['sekarang', 'saat ini', 'present', 'current'],  // sekarang
  ['segera', 'langsung', 'immediate', 'immediately'],  // segera
  ['s1', 'sarjana', 'bachelor', 'undergraduate', 'strata 1'],  // S1
  ['s2', 'magister', 'master', 'postgraduate', 'strata 2'],  // S2
  ['d3', 'diploma', 'diploma 3', 'associate'],  // D3
  ['sma', 'smk', 'sma/smk', 'high school', 'senior high school'],  // SMA atau SMK
  ['full-time', 'full time', 'fulltime', 'penuh waktu'],  // penuh waktu
  ['part-time', 'part time', 'parttime', 'paruh waktu'],  // paruh waktu
  ['magang', 'internship', 'intern'],  // magang
  ['kontrak', 'contract'],  // kontrak
  ['remote', 'jarak jauh', 'wfh', 'work from home'],  // jarak jauh
  ['hybrid', 'hibrida'],  // hibrida
  ['onsite', 'on-site', 'on site', 'wfo', 'di kantor'],  // di kantor
  ['januari', 'january', 'jan'],  // Januari
  ['februari', 'february', 'feb'],  // Februari
  ['maret', 'march', 'mar'],  // Maret
  ['april', 'apr'],  // April
  ['mei', 'may'],  // Mei
  ['juni', 'june', 'jun'],  // Juni
  ['juli', 'july', 'jul'],  // Juli
  ['agustus', 'august', 'agu', 'agt', 'aug'],  // Agustus
  ['september', 'sep', 'sept'],  // September
  ['oktober', 'october', 'okt', 'oct'],  // Oktober
  ['november', 'nov'],  // November
  ['desember', 'december', 'des', 'dec'],  // Desember
]

// Indeks pencarian: untuk setiap kata di setiap kelompok, simpan kelompoknya (kata -> seluruh kelompok). Loop `for ... for ...` bersarang
// tanpa kurung kurawal: baris di bawahnya adalah isi loop dalam. Bila satu kata muncul di dua kelompok, kelompok terakhir yang dipakai.
const ALIASES = new Map<string, readonly string[]>()
// Setiap kata menunjuk ke seluruh kelompok padanannya.
for (const group of ALIAS_GROUPS) for (const word of group) ALIASES.set(word, group)

/** Teks dibandingkan tanpa huruf besar, aksen, dan tanda baca ("company?No" dan "company? no" sama). */
// Bentuk inti teks: NFKC, huruf kecil, semua deretan karakter BUKAN huruf/angka (`/[^\p{L}\p{N}]+/gu`) diganti satu spasi, lalu trim.
// Sehingga "company?No" dan "company? no" sama-sama menjadi "company no".
const questionCore = (raw: unknown): string =>
  String(raw ?? '')  // null atau undefined menjadi teks kosong
    .normalize('NFKC')  // normalisasi NFKC
    .toLowerCase()  // huruf kecil
    .replace(/[^\p{L}\p{N}]+/gu, ' ')  // ganti semua yang bukan huruf atau angka dengan spasi
    .trim()  // buang spasi pinggir

/**
 * Sisa `text` sesudah awalan pertanyaan dibuang: "<pertanyaan> <pilihan>" menjadi "<pilihan>". Awalan hanya dibuang bila
 * `text` diawali salah satu pertanyaan pada batas kata (huruf besar-kecil dan tanda baca tidak berpengaruh) dan masih ada
 * sisanya. Hasilnya sudah dinormalkan (huruf kecil, tanpa tanda baca). Selain itu `text` dikembalikan apa adanya.
 *
 * Kartu "Agen butuh jawabanmu" dan panel ekstensi menyimpan jawaban radio sebagai teks pilihan yang dibaca dari halaman, dan
 * pada markup ARIA (Workable: `aria-labelledby="<judul> <label>"`) teks itu berbentuk "<pertanyaan> <pilihan>".
 */
export function stripQuestionPrefix(text: string, questions: readonly string[]): string {
  // Langkah: untuk tiap pertanyaan q (bentuk intinya qc): bila teks lebih panjang dari qc dan diawali "qc " (dengan spasi, sehingga hanya
  // cocok pada batas kata), kembalikan sisa teks (tanpa awalan, sudah dinormalkan). Tidak ada yang cocok -> teks asli.
  // Kalau diubah: bila `core.length > qc.length` dihapus, teks yang persis sama dengan pertanyaan menjadi string kosong.
  // Inti teks: tanpa tanda baca.
  const core = questionCore(text)
  // Untuk tiap pertanyaan yang diberikan.
  for (const q of questions) {
    // Inti pertanyaan.
    const qc = questionCore(q)
    // Teks diawali pertanyaan itu dan masih ada sisa: kembalikan sisanya.
    if (qc && core.length > qc.length && core.startsWith(`${qc} `)) return core.slice(qc.length + 1)
  }
  // Tidak ada awalan yang cocok: teks apa adanya.
  return text
}

/** Padanan jawaban (tanpa jawaban itu sendiri), atau daftar kosong. */
export function optionAliases(answer: unknown): string[] {
  // Padanan jawaban = isi kelompok ALIASES milik jawaban itu, tanpa jawaban itu sendiri (`filter((w) => w !== wanted)`).
  // Tidak ada kelompok -> `?? []` memberi daftar kosong.
  // Jawaban dinormalisasi.
  const wanted = normalizeOptionText(answer)
  // Padanan dari kelompok, kecuali kata itu sendiri.
  return (ALIASES.get(wanted) ?? []).filter((w) => w !== wanted)
}

/** Aturan 1 dan 2 untuk satu jawaban yang sudah dinormalkan: pilihan tunggal, 'ambiguous', atau null. */
function matchOne(wanted: string, list: string[]): string | 'ambiguous' | null {
  // Aturan 1 dan 2. Pertama: pilihan yang sama persis (sesudah normalisasi): satu -> kembalikan; lebih dari satu -> 'ambiguous'
  // (pilihan duplikat). Kedua: pilihan yang BERAWALAN jawaban dan sesudah awalan itu sampai akhir atau ada batas kata
  // (isBoundaryChar). Satu -> kembalikan; lebih dari satu -> 'ambiguous'; nol -> null. Tipe `string | 'ambiguous' | null` memakai
  // literal 'ambiguous' sebagai tanda khusus.
  // Cocok persis (setelah normalisasi).
  const exact = list.filter((o) => normalizeOptionText(o) === wanted)
  // Tepat satu: itu.
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return 'ambiguous' // pilihan duplikat
  // Cocok berawalan: pilihan yang diawali jawaban dan berakhir di batas kata.
  const prefixed = list.filter((o) => {
    // Pilihan dinormalisasi.
    const norm = normalizeOptionText(o)
    // Diawali jawaban; sama panjang, atau huruf berikutnya bukan huruf atau angka.
    return norm.startsWith(wanted) && (norm.length === wanted.length || isBoundaryChar(norm[wanted.length]))
  })
  // Tepat satu: itu.
  if (prefixed.length === 1) return prefixed[0]
  // Lebih dari satu: ambigu; tidak ada: null.
  return prefixed.length > 1 ? 'ambiguous' : null
}

/** Pilihan yang cocok dengan `answer`, atau null (tidak ada, kosong, atau ambigu). `options` kosong tidak ditangani di sini. */
export function matchOptionStrict(answer: unknown, options: readonly unknown[]): string | null {
  // Langkah kerja:
  //   1. Normalkan jawaban; kosong -> null. Bersihkan daftar pilihan (ke string, buang kosong).
  //   2. matchOne(jawaban, daftar): 'ambiguous' -> null; ada -> kembalikan pilihan aslinya (bukan teks normalisasi).
  //   3. Tidak ada: coba SEMUA padanan jawaban (ID-EN). Salah satu ambigu -> null. Kumpulkan pilihan yang cocok di Set (`hits`).
  //   4. Hanya bila `hits` berisi TEPAT SATU pilihan -> kembalikan; nol atau lebih dari satu -> null.
  // Kalau diubah: mengganti `hits.size === 1` menjadi `>= 1` membuat jawaban ambigu terpetakan ke pilihan acak pertama.
  // Jawaban dinormalisasi.
  const wanted = normalizeOptionText(answer)
  // Kosong: tidak ada pilihan.
  if (!wanted) return null
  // Daftar pilihan sebagai teks, buang yang kosong.
  const list = options.map((o) => String(o ?? '')).filter((o) => o.trim() !== '')

  // Coba cocok langsung.
  const direct = matchOne(wanted, list)
  // Ambigu: null (jangan menebak).
  if (direct === 'ambiguous') return null
  // Ada satu: pilih itu.
  if (direct) return direct

  // Padanan ID-EN: setiap padanan dicoba; semua yang cocok harus menunjuk pilihan yang sama.
  // Himpunan pilihan yang cocok lewat padanan.
  const hits = new Set<string>()
  // Coba tiap padanan jawaban.
  for (const alias of optionAliases(wanted)) {
    // Cari pilihan untuk padanan itu.
    const hit = matchOne(alias, list)
    // Ambigu: null.
    if (hit === 'ambiguous') return null
    // Ketemu: tambahkan.
    if (hit) hits.add(hit)
  }
  // Tepat satu pilihan yang cocok: itu; selain itu null.
  return hits.size === 1 ? [...hits][0] : null
}

/**
 * `matchOptionStrict` untuk jawaban atau pilihan yang memuat judul pertanyaan. Kecocokan penuh dicoba dulu. Bila tidak ada,
 * awalan pertanyaan dibuang dari jawaban DAN dari setiap pilihan ("Are you ...? No" cocok dengan pilihan "No", dan "No"
 * cocok dengan pilihan "Are you ...? No"), lalu aturan yang sama dipakai pada sisanya: persis, atau tepat satu pilihan berawalan
 * jawaban pada batas kata. "No" tidak pernah cocok dengan "Yes". Hasil kembar atau tanpa padanan: null (kolom dikosongkan
 * supaya pengguna ditanya), tidak pernah menebak. Pilihan yang dikembalikan selalu salinan persis dari `options`.
 */
export function matchOptionForQuestion(answer: unknown, options: readonly unknown[], questions: readonly string[]): string | null {
  // Langkah: (1) coba pencocokan penuh dulu (matchOptionStrict); ada hasil atau tak ada pertanyaan -> selesai. (2) Buang awalan
  // pertanyaan dari jawaban DAN dari setiap pilihan (stripQuestionPrefix); bila tidak ada yang berubah -> null. (3) Cocokkan sisa
  // dengan matchOptionStrict. (4) Pulihkan pilihan ASLI (rawOptions) berdasarkan indeksnya; hanya bila tepat satu pilihan
  // menghasilkan teks itu (`flatMap` mengumpulkan indeks yang cocok), kalau tidak null.
  // Coba cocok langsung.
  const direct = matchOptionStrict(answer, options)
  // Cocok, atau tidak ada pertanyaan untuk dibuang: selesai.
  if (direct !== null || questions.length === 0) return direct

  // Jawaban asli sebagai teks.
  const rawAnswer = String(answer ?? '')
  // Pilihan asli sebagai teks.
  const rawOptions = options.map((o) => String(o ?? ''))
  // Buang awalan pertanyaan dari jawaban.
  const strippedAnswer = stripQuestionPrefix(rawAnswer, questions)
  // Buang awalan pertanyaan dari tiap pilihan.
  const strippedOptions = rawOptions.map((o) => stripQuestionPrefix(o, questions))
  // Tidak ada yang berubah: tidak ada hasil baru, null.
  if (strippedAnswer === rawAnswer && strippedOptions.every((o, i) => o === rawOptions[i])) return null

  // Coba cocok lagi setelah awalan dibuang.
  const hit = matchOptionStrict(strippedAnswer, strippedOptions)
  // Tidak cocok: null.
  if (hit === null) return null
  // Cari posisi pilihan yang hasilnya sama.
  const at = strippedOptions.flatMap((o, i) => (o === hit ? [i] : []))
  // Tepat satu posisi: kembalikan pilihan aslinya (dengan awalan); selain itu null.
  return at.length === 1 ? rawOptions[at[0]] : null
}
