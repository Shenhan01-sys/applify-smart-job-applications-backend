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

export function normalizeOptionText(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!:;,\s]+$/, '')
}

const isBoundaryChar = (ch: string): boolean => !/[\p{L}\p{N}]/u.test(ch)

/**
 * Kelompok padanan yang maknanya sama persis. Hanya kata tunggal atau frasa baku; tidak ada sinonim longgar.
 * Bulan memakai nama lengkap dan singkatan tiga huruf.
 */
const ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['indonesia', 'indonesian', 'wni'],
  ['ya', 'yes', 'y'],
  ['tidak', 'no', 'tdk', 'n'],
  ['laki-laki', 'laki laki', 'pria', 'male', 'man'],
  ['perempuan', 'wanita', 'female', 'woman'],
  ['lainnya', 'lain-lain', 'other', 'others'],
  ['belum', 'not yet'],
  ['sudah', 'already'],
  ['bersedia', 'willing'],
  ['tidak bersedia', 'not willing', 'unwilling'],
  ['sekarang', 'saat ini', 'present', 'current'],
  ['segera', 'langsung', 'immediate', 'immediately'],
  ['s1', 'sarjana', 'bachelor', 'undergraduate', 'strata 1'],
  ['s2', 'magister', 'master', 'postgraduate', 'strata 2'],
  ['d3', 'diploma', 'diploma 3', 'associate'],
  ['sma', 'smk', 'sma/smk', 'high school', 'senior high school'],
  ['full-time', 'full time', 'fulltime', 'penuh waktu'],
  ['part-time', 'part time', 'parttime', 'paruh waktu'],
  ['magang', 'internship', 'intern'],
  ['kontrak', 'contract'],
  ['remote', 'jarak jauh', 'wfh', 'work from home'],
  ['hybrid', 'hibrida'],
  ['onsite', 'on-site', 'on site', 'wfo', 'di kantor'],
  ['januari', 'january', 'jan'],
  ['februari', 'february', 'feb'],
  ['maret', 'march', 'mar'],
  ['april', 'apr'],
  ['mei', 'may'],
  ['juni', 'june', 'jun'],
  ['juli', 'july', 'jul'],
  ['agustus', 'august', 'agu', 'agt', 'aug'],
  ['september', 'sep', 'sept'],
  ['oktober', 'october', 'okt', 'oct'],
  ['november', 'nov'],
  ['desember', 'december', 'des', 'dec'],
]

const ALIASES = new Map<string, readonly string[]>()
for (const group of ALIAS_GROUPS) for (const word of group) ALIASES.set(word, group)

/** Teks dibandingkan tanpa huruf besar, aksen, dan tanda baca ("company?No" dan "company? no" sama). */
const questionCore = (raw: unknown): string =>
  String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

/**
 * Sisa `text` sesudah awalan pertanyaan dibuang: "<pertanyaan> <pilihan>" menjadi "<pilihan>". Awalan hanya dibuang bila
 * `text` diawali salah satu pertanyaan pada batas kata (huruf besar-kecil dan tanda baca tidak berpengaruh) dan masih ada
 * sisanya. Hasilnya sudah dinormalkan (huruf kecil, tanpa tanda baca). Selain itu `text` dikembalikan apa adanya.
 *
 * Kartu "Agen butuh jawabanmu" dan panel ekstensi menyimpan jawaban radio sebagai teks pilihan yang dibaca dari halaman, dan
 * pada markup ARIA (Workable: `aria-labelledby="<judul> <label>"`) teks itu berbentuk "<pertanyaan> <pilihan>".
 */
export function stripQuestionPrefix(text: string, questions: readonly string[]): string {
  const core = questionCore(text)
  for (const q of questions) {
    const qc = questionCore(q)
    if (qc && core.length > qc.length && core.startsWith(`${qc} `)) return core.slice(qc.length + 1)
  }
  return text
}

/** Padanan jawaban (tanpa jawaban itu sendiri), atau daftar kosong. */
export function optionAliases(answer: unknown): string[] {
  const wanted = normalizeOptionText(answer)
  return (ALIASES.get(wanted) ?? []).filter((w) => w !== wanted)
}

/** Aturan 1 dan 2 untuk satu jawaban yang sudah dinormalkan: pilihan tunggal, 'ambiguous', atau null. */
function matchOne(wanted: string, list: string[]): string | 'ambiguous' | null {
  const exact = list.filter((o) => normalizeOptionText(o) === wanted)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return 'ambiguous' // pilihan duplikat
  const prefixed = list.filter((o) => {
    const norm = normalizeOptionText(o)
    return norm.startsWith(wanted) && (norm.length === wanted.length || isBoundaryChar(norm[wanted.length]))
  })
  if (prefixed.length === 1) return prefixed[0]
  return prefixed.length > 1 ? 'ambiguous' : null
}

/** Pilihan yang cocok dengan `answer`, atau null (tidak ada, kosong, atau ambigu). `options` kosong tidak ditangani di sini. */
export function matchOptionStrict(answer: unknown, options: readonly unknown[]): string | null {
  const wanted = normalizeOptionText(answer)
  if (!wanted) return null
  const list = options.map((o) => String(o ?? '')).filter((o) => o.trim() !== '')

  const direct = matchOne(wanted, list)
  if (direct === 'ambiguous') return null
  if (direct) return direct

  // Padanan ID-EN: setiap padanan dicoba; semua yang cocok harus menunjuk pilihan yang sama.
  const hits = new Set<string>()
  for (const alias of optionAliases(wanted)) {
    const hit = matchOne(alias, list)
    if (hit === 'ambiguous') return null
    if (hit) hits.add(hit)
  }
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
  const direct = matchOptionStrict(answer, options)
  if (direct !== null || questions.length === 0) return direct

  const rawAnswer = String(answer ?? '')
  const rawOptions = options.map((o) => String(o ?? ''))
  const strippedAnswer = stripQuestionPrefix(rawAnswer, questions)
  const strippedOptions = rawOptions.map((o) => stripQuestionPrefix(o, questions))
  if (strippedAnswer === rawAnswer && strippedOptions.every((o, i) => o === rawOptions[i])) return null

  const hit = matchOptionStrict(strippedAnswer, strippedOptions)
  if (hit === null) return null
  const at = strippedOptions.flatMap((o, i) => (o === hit ? [i] : []))
  return at.length === 1 ? rawOptions[at[0]] : null
}
