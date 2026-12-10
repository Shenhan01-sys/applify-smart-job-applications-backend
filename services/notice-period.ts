/*
 * =====================================================================================================
 * services/notice-period.ts  |  JAWABAN "MASA PEMBERITAHUAN" (NOTICE PERIOD) UNTUK FORMULIR
 * =====================================================================================================
 *
 * PERAN FILE
 *   Satu aturan untuk menjawab pertanyaan "berapa lama notice period Anda?" dari kolom
 *   `user_automation_settings.notice_period` (jumlah hari). Aturannya mengikuti bentuk kolom formulir: kolom angka
 *   menerima "0" atau "30", kolom teks menerima "Immediately" atau "30 days", select/radio memilih pilihan yang
 *   padan ("< 1 Month", "Can join ASAP"). Nilai 0 berarti bisa mulai langsung; null/kosong berarti belum diisi, jadi
 *   pengguna ditanya (tidak ditebak).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/form-autofill.service.ts (pengisi formulir sisi server: POST /api/ai/fill-form di
 *   api/routes/ai.ts dan jalur kartu persetujuan), services/extension-planner.ts (perencana ekstensi Chrome:
 *   POST /api/extension/plan-form di api/routes/extension.ts), services/settings-fact-precedence.ts,
 *   services/notice-saved-answer.ts, dan services/agent-run.service.ts (rute di api/routes/extension-agent.ts).
 *   File ini memanggil matchOptionStrict() di services/option-match.ts untuk mencocokkan pilihan.
 *   Tes: tests/notice-period-numeric-uat053.test.ts, tests/notice-period-planner-uat053.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip satu class "Rule/Presenter" yang memformat satu nilai database sesuai tipe input form tujuan.
 *
 * DAFTAR ISI
 *   noticePeriodDays()          membaca nilai notice_period menjadi jumlah hari (atau null)
 *   IMMEDIATE_NOTICE_ANSWER, NOTICE_UNIT_LABEL   jawaban "Immediately" dan regex satuan
 *   HOW_LONG_RE, WHEN_AVAILABLE_RE, asksNoticeLength()   membedakan "berapa lama" dari "kapan bisa mulai"
 *   NOTICE_QUESTION_RE, isNoticePeriodQuestion()         mengenali pertanyaan notice period
 *   DAYS_PER_UNIT, UNIT, asDays()                        konversi satuan ke hari
 *   IMMEDIATE_OPTION_RE, NEGATED_OPTION_RE, UNDER_ONE_RE regex untuk memilih opsi
 *   optionInterval()            membaca selang hari yang diwakili satu pilihan ("1-3 months", "< 1 Month")
 *   pickForZero(), pickForDays()   memilih opsi untuk 0 hari dan untuk hari positif
 *   NoticeField, noticePeriodAnswer()   fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa 0 dibedakan dari null?
 *   J: Di halaman Profil tertulis "Isi 0 bila bisa langsung". 0 = sah, bisa mulai hari ini; null/kosong = belum diisi.
 *      Karena itu noticePeriodDays mengembalikan 0 sebagai angka 0, bukan null.
 *   T: Kenapa kolom teks bisa menerima "0" bukan "Immediately"?
 *   J: Kasus UAT-053 (Dealls): kolom bertipe teks tetapi menolak huruf. Untuk pertanyaan "berapa lama" dijawab "0";
 *      untuk pertanyaan "kapan bisa mulai" tetap "Immediately".
 *   T: Bagaimana memilih opsi bila tidak ada yang persis sama?
 *   J: optionInterval mengubah opsi menjadi selang hari; opsi dipakai hanya bila TEPAT SATU selang memuat hari
 *      pengguna. Bila ada dua atau nol kandidat, hasilnya kosong dan pengguna ditanya.
 */
// matchOptionStrict(jawaban, daftarPilihan) = pilihan yang cocok persis/berawalan/padanan ID-EN, atau null bila tidak ada atau ambigu (option-match.ts).
import { matchOptionStrict } from './option-match.js'

// STATUS UAT-053: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
//
// Masa pemberitahuan (notice period) dari kolom `user_automation_settings.notice_period` (hari), satu aturan untuk pengisi formulir server
// (`form-autofill.service.ts`) dan perencana ekstensi (`extension-planner.ts`). Semantik UAT-051: 0 yang tersimpan berarti bisa mulai
// langsung ("Immediately"); null atau kosong berarti belum diisi dan jawabannya dibiarkan untuk pengguna.
// UAT-053 (Dealls, PT Artra Intra Teknologi, 3 Des 2026): perencana ekstensi tidak punya aturan ini, jadi pertanyaan "Berapa lama masa
// pemberitahuan (notice period) Anda di perusahaan saat ini?" tidak terjawab walau notice_period tersimpan 0.

/**
 * Masa pemberitahuan dalam hari dari kolom `notice_period`. Beda dengan positiveSettingNumber: 0 yang tersimpan
 * berarti bisa mulai langsung (petunjuk di Profil: "Isi 0 bila bisa langsung"), jadi 0 dikembalikan sebagai 0.
 * Belum diisi (null): kosong, null, teks kosong, bukan angka, tak terhingga, dan negatif.
 */
export function noticePeriodDays(value: unknown): number | null {
  // Langkah: (1) selain angka/teks -> null; (2) teks kosong -> null; (3) ubah ke angka (`Number(value.trim())`);
  // (4) hanya angka terbatas dan >= 0 yang sah (Number.isFinite menolak NaN/Infinity), selain itu null. 0 dikembalikan sebagai 0.
  // Kalau diubah: mengganti `n >= 0` menjadi `n > 0` membuat "bisa langsung" (0) dianggap belum diisi.
  // Bukan angka dan bukan teks: null.
  if (typeof value !== 'number' && typeof value !== 'string') return null
  // Teks kosong: belum diisi, null.
  if (typeof value === 'string' && value.trim() === '') return null
  // Angka dipakai langsung; teks dipangkas lalu diubah ke angka.
  const n = typeof value === 'number' ? value : Number(value.trim())
  // Hanya angka hingga yang tidak negatif yang sah (0 = bisa langsung); selain itu null.
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Jawaban teks bebas untuk masa pemberitahuan 0. Pilihan select atau radio dicocokkan lewat option-match (alias Immediate, Segera, Langsung). */
export const IMMEDIATE_NOTICE_ANSWER = 'Immediately'

/** Label yang menyebut satuan: jawabannya angka (0), bukan kata. */
// Regex satuan waktu (Inggris + Indonesia): `\b` = batas kata, `(?:days?|...)` = salah satu satuan, `s?` membuat huruf "s" opsional.
export const NOTICE_UNIT_LABEL = /\b(?:days?|weeks?|months?|hari|minggu|bulan)\b/i

// ---- Catatan penjelasan untuk HOW_LONG_RE, WHEN_AVAILABLE_RE, dan asksNoticeLength (dua regex di bawah) ----
// HOW_LONG_RE mengenali pertanyaan "berapa lama": "berapa lama", "lama masa", "how long", "how much notice", "length of",
//   "durasi", "how many days/weeks/months", "berapa hari/minggu/bulan". Tiap alternatif diawali `\b` (batas kata) dan `\s+`
//   = satu atau lebih spasi.
// WHEN_AVAILABLE_RE mengenali pertanyaan "kapan": kapan, when, availab* (available/availability), ketersediaan, "bisa mulai",
//   start*, mulai, join*, bergabung, earliest. `\w*` = nol atau lebih huruf/angka.
// asksNoticeLength = true bila cocok HOW_LONG_RE DAN tidak cocok WHEN_AVAILABLE_RE. Contoh: "How long is your notice
//   period?" true; "When can you start?" false; "Availability to start" false.
// Kalau diubah: bila `!WHEN_AVAILABLE_RE.test(text)` dihapus, pertanyaan "kapan bisa mulai" ikut dijawab angka "0".
// STATUS UAT-053: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
// Dealls (PT Artra Intra Teknologi): kolom "Berapa lama masa pemberitahuan ..." bertipe teks tetapi hanya menerima angka ("Please input
// in numbers/decimals only." untuk "Bisa segera"). Pertanyaan LAMA ("berapa lama", "how long", "how much notice", "length of") dengan
// notice_period 0 dijawab "0": angka sah di kolom teks bebas maupun kolom berangka. Pertanyaan KAPAN bisa mulai atau ketersediaan
// tetap dijawab "Immediately".
const HOW_LONG_RE = /\bberapa\s+lama\b|\blama\s+masa\b|\bhow\s+long\b|\bhow\s+much\s+notice\b|\blength\s+of\b|\bdurasi\b|\bhow\s+many\s+(?:days|weeks|months)\b|\bberapa\s+(?:hari|minggu|bulan)\b/i
const WHEN_AVAILABLE_RE = /\bkapan\b|\bwhen\b|\bavailab\w*|\bketersediaan\b|\bbisa\s+mulai\b|\bstart\w*\b|\bmulai\b|\bjoin\w*\b|\bbergabung\b|\bearliest\b/i  // pola pertanyaan "kapan" (kapan, when, availability, mulai, join, bergabung)
/** true bila label menanyakan berapa lama masa pemberitahuannya (bukan kapan bisa mulai). */
export const asksNoticeLength = (label: unknown): boolean => {
  // Label dijadikan teks (bukan teks: kosong).
  const text = typeof label === 'string' ? label : ''
  // "Berapa lama" dan bukan "kapan".
  return HOW_LONG_RE.test(text) && !WHEN_AVAILABLE_RE.test(text)
}

/** Pertanyaan masa pemberitahuan. "Availability to start" dan "kapan bisa mulai" sengaja bukan: itu tanggal, bukan masa pemberitahuan. */
// Regex pertanyaan notice period: "notice period" (spasi opsional `\s*`), "masa pemberitahuan", "periode pemberitahuan", "masa notice",
// "how much notice", "length of (your) notice". Flag `i` = tidak peka huruf besar-kecil. "Availability to start" sengaja tidak termasuk.
const NOTICE_QUESTION_RE =
  /\bnotice\s*period\b|\bmasa\s+pemberitahuan\b|\bperiode\s+pemberitahuan\b|\bmasa\s+notice\b|\bhow\s+much\s+notice\b|\blength\s+of\s+(?:your\s+)?notice\b/i  // pola pertanyaan masa pemberitahuan
export const isNoticePeriodQuestion = (label: unknown): boolean => typeof label === 'string' && NOTICE_QUESTION_RE.test(label)  // true bila label berupa teks dan cocok pola

// Tabel konversi satuan -> hari (Record<string, number> = objek kunci teks, nilai angka). Bulan = 30 hari, minggu = 7 hari (pendekatan, bukan kalender).
const DAYS_PER_UNIT: Record<string, number> = { day: 1, days: 1, hari: 1, week: 7, weeks: 7, minggu: 7, month: 30, months: 30, bulan: 30 }
// Potongan pola regex satuan, disisipkan ke RegExp lewat template string `${UNIT}`. Kelompok penangkap `( )` membuat satuan dapat dibaca dari hasil exec.
const UNIT = '(days?|hari|weeks?|minggu|months?|bulan)'
// Mengubah "angka" teks + satuan menjadi hari: koma desimal diganti titik (`n.replace(',', '.')`), dikali jumlah hari satuan (`?? 1` bila satuan tak dikenal).
const asDays = (n: string, unit: string): number => Number(n.replace(',', '.')) * (DAYS_PER_UNIT[unit.toLowerCase()] ?? 1)

/** Pilihan yang menyatakan "langsung": Immediately, ASAP, Segera, tanpa notice. Pilihan yang menyangkal ("not immediately", "tidak bisa langsung") bukan. */
// IMMEDIATE_OPTION_RE: pilihan yang berarti "langsung" (immediately, asap, segera, langsung, no notice, nol, "0", ...).
// NEGATED_OPTION_RE: kata penyangkal (not, cannot, tidak, belum, bukan) agar "not immediately" tidak dianggap langsung.
const IMMEDIATE_OPTION_RE = /\b(?:immediate(?:ly)?|asap|as soon as possible|right away|segera|langsung|no notice|tanpa notice|none|nol|0)\b/i
const NEGATED_OPTION_RE = /\b(?:not|cannot|can't|tidak|belum|bukan)\b/i  // kata penyangkal (not, tidak, belum, bukan) membatalkan arti "langsung"
/** Pilihan batas atas satu satuan ("< 1 Month", "Less than 1 week", "Kurang dari 1 bulan"): 0 hari termasuk di dalamnya. */
// UNDER_ONE_RE dibangun dengan `new RegExp(string, 'i')`; di dalam string, backslash ditulis dua kali (`\\s` menjadi `\s` di regex).
// Artinya: awal teks lalu "<", "<=", "less than", "under", atau "kurang dari", spasi opsional, "1", spasi opsional, satuan. Cocok untuk
// "< 1 Month", "Less than 1 week", "Kurang dari 1 bulan" (batas atas satu satuan, 0 hari termasuk di dalamnya).
const UNDER_ONE_RE = new RegExp(`^(?:<|<=|less than|under|kurang dari)\\s*1\\s*${UNIT}\\b`, 'i')

/** Selang hari yang dinyatakan satu pilihan ("1-3 months", "< 1 Month", "> 1 Month", "3+ months", "30 days"), atau null bila bukan bentuk itu. */
function optionInterval(option: string): { lo: number; hi: number; exact: boolean } | null {
  // Tujuh bentuk pilihan dicoba berurutan (regex dibangun lewat `new RegExp`). Hasil { lo, hi, exact } = selang hari terkecil dan
  // terbesar yang diwakili pilihan itu:
  //   "a-b satuan" / "a to b" / "a sampai b" / "a s/d b"  -> lo = a, hi = b (dalam hari)
  //   "< n satuan", "less than", "under", "kurang dari"      -> lo = 0, hi = n - 1
  //   "<= n", "up to n", "max n"                              -> lo = 0, hi = n
  //   "> n", "more than", "over", "lebih dari"                -> lo = n + 1, hi = Infinity
  //   ">= n", "at least", "minimal"                           -> lo = n, hi = Infinity
  //   "n+ satuan"                                              -> lo = n, hi = Infinity
  //   "n satuan" (persis)                                      -> lo = hi = n, exact = true
  // Yang tak cocok satu pun -> null. `Infinity` = tak terbatas ke atas ("> 1 Month").
  const t = option.toLowerCase().replace(/\s+/g, ' ').trim()
  // Pola "a-b satuan" ("1-3 months"): rentang dua angka.
  let m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*(?:-|–|to|sampai|s/d)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Cocok: rentang a sampai b dalam hari, bukan persis.
  if (m) return { lo: asDays(m[1], m[3]), hi: asDays(m[2], m[3]), exact: false }
  // Pola "< n satuan" ("< 1 Month"): batas atas.
  m = new RegExp(`^(?:<|less than|under|kurang dari)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Kurang dari n: dari 0 sampai n dikurangi 1 hari.
  if (m) return { lo: 0, hi: asDays(m[1], m[2]) - 1, exact: false }
  // Pola "<= n", "up to n", "max n".
  m = new RegExp(`^(?:<=|up to|max(?:imum)?)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Sampai n hari: dari 0 sampai n.
  if (m) return { lo: 0, hi: asDays(m[1], m[2]), exact: false }
  // Pola "> n", "more than", "lebih dari".
  m = new RegExp(`^(?:>|more than|over|lebih dari)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Lebih dari n: dari n + 1 hari ke atas (tak terbatas).
  if (m) return { lo: asDays(m[1], m[2]) + 1, hi: Infinity, exact: false }
  // Pola ">= n", "at least", "minimal".
  m = new RegExp(`^(?:>=|at least|minimal)\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Mulai n hari ke atas.
  if (m) return { lo: asDays(m[1], m[2]), hi: Infinity, exact: false }
  // Pola "n+ satuan".
  m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*\\+\\s*${UNIT}$`).exec(t)
  // n hari ke atas.
  if (m) return { lo: asDays(m[1], m[2]), hi: Infinity, exact: false }
  // Pola persis "n satuan" ("30 days").
  m = new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*${UNIT}$`).exec(t)
  // Tepat n hari (exact true).
  if (m) return { lo: asDays(m[1], m[2]), hi: asDays(m[1], m[2]), exact: true }
  // Tak cocok satu pun: null.
  return null
}

/** Pilihan untuk 0 hari: padanan Immediately dan "0" (option-match), lalu satu-satunya pilihan "langsung" ("Can join ASAP", "Bisa segera"), lalu satu-satunya batas bawah ("< 1 Month"). */
function pickForZero(options: string[]): { value: string; confidence: number } | null {
  // Urutan pencarian untuk 0 hari: (1) padanan teks "Immediately", "0 days", "0 hari", "0" lewat matchOptionStrict (keyakinan 0.9);
  // (2) bila tepat SATU pilihan berbunyi "langsung" dan tidak menyangkal -> pilih itu (0.9); lebih dari satu -> null (ambigu);
  // (3) bila tepat SATU pilihan "< 1 satuan" -> pilih itu (0.8, lebih rendah karena hanya perkiraan); selain itu null.
  // Coba padanan teks persis untuk 0 hari: "Immediately", "0 days", "0 hari", "0".
  for (const candidate of [IMMEDIATE_NOTICE_ANSWER, '0 days', '0 hari', '0']) {
    // Cari pilihan yang cocok persis atau berawalan.
    const hit = matchOptionStrict(candidate, options)
    // Ketemu: pilih itu dengan keyakinan 0.9.
    if (hit) return { value: hit, confidence: 0.9 }
  }
  // Pilihan yang berarti "langsung" dan tidak menyangkal.
  const immediate = options.filter((o) => IMMEDIATE_OPTION_RE.test(o) && !NEGATED_OPTION_RE.test(o))
  // Tepat satu: pilih itu (0.9).
  if (immediate.length === 1) return { value: immediate[0], confidence: 0.9 }
  // Lebih dari satu: ambigu, null (pengguna ditanya).
  if (immediate.length > 1) return null
  // Pilihan "< 1 satuan" (batas atas satu satuan).
  const under = options.filter((o) => UNDER_ONE_RE.test(o.trim()))
  // Tepat satu: pilih itu (0.8, lebih rendah karena hanya perkiraan); selain itu null.
  return under.length === 1 ? { value: under[0], confidence: 0.8 } : null
}

/** Pilihan untuk hari positif: padanan teks persis ("30 days", "1 month", "2 weeks"), lalu satu-satunya pilihan yang selangnya memuat hari itu. */
function pickForDays(options: string[], days: number): { value: string; confidence: number } | null {
  // Kandidat teks untuk N hari: "30 days", "30 hari", "30"; bila kelipatan 30 ditambah "1 month/1 months/1 bulan"; bila kelipatan 7 ditambah
  // "2 week/2 weeks/2 minggu". Dicoba satu per satu lewat matchOptionStrict (keyakinan 0.9). Bila tak ada yang cocok, cari pilihan yang SELANGnya
  // memuat hari itu (optionInterval); hanya bila tepat satu pilihan -> dipilih (0.85), selain itu null.
  const candidates = [`${days} days`, `${days} hari`, String(days)]
  // Kelipatan 30 hari: tambah padanan bulan.
  if (days % 30 === 0) candidates.push(`${days / 30} month`, `${days / 30} months`, `${days / 30} bulan`)
  // Kelipatan 7 hari: tambah padanan minggu.
  if (days % 7 === 0) candidates.push(`${days / 7} week`, `${days / 7} weeks`, `${days / 7} minggu`)
  // Coba tiap kandidat teks persis.
  for (const candidate of candidates) {
    // Cari pilihan yang cocok persis atau berawalan.
    const hit = matchOptionStrict(candidate, options)
    // Ketemu: pilih itu (0.9).
    if (hit) return { value: hit, confidence: 0.9 }
  }
  // Pilihan yang rentangnya memuat jumlah hari itu.
  const inside = options.filter((o) => {
    // Rentang pilihan (null bila bentuknya tak dikenal).
    const iv = optionInterval(o.trim())
    // Hari ada di dalam rentang.
    return iv !== null && days >= iv.lo && days <= iv.hi
  })
  // Tepat satu pilihan memuat: pilih itu (0.85); selain itu null.
  return inside.length === 1 ? { value: inside[0], confidence: 0.85 } : null
}

// Bentuk kolom formulir yang dibaca noticePeriodAnswer: type (mis. 'number'), options (pilihan select/radio), phraseWhenUnitless
// (jawab dengan satuan "30 days" bila label tidak menyebut satuan; bawaan false).
export interface NoticeField {
  type?: string  // tipe input (misalnya number)
  options?: string[]  // daftar pilihan select atau radio
  /** Kolom teks tanpa satuan di label dijawab dengan satuan ("30 days"), bukan angka polos. Bawaan: angka polos (pengisi formulir server). */
  phraseWhenUnitless?: boolean  // jawab dengan satuan ("30 days") bila label tak menyebut satuan; bawaan false
}

/**
 * Jawaban masa pemberitahuan dari `notice_period`. Belum diisi: kosong, keyakinan 0 (pengguna ditanya). 0: select atau radio memilih
 * pilihan "langsung" (tanpa padanan: kosong), teks bebas "Immediately", isian berangka atau bersatuan "0". Hari positif: pilihan yang
 * cocok, atau angka dalam satuan yang ditanyakan (bulan dibulatkan ke bawah; satuan yang jatuh ke 0 dibiarkan kosong untuk pengguna).
 */
export function noticePeriodAnswer(label: string, noticePeriod: unknown, field: NoticeField = {}): { value: string; confidence: number } {
  // Langkah kerja:
  //   1. noticePeriodDays: belum diisi -> { value: '', confidence: 0 } (pengguna ditanya).
  //   2. Hari = 0: bila ada pilihan -> pickForZero (atau kosong); bila tanpa pilihan -> "0" untuk kolom angka / label bersatuan /
  //      pertanyaan "berapa lama", selain itu "Immediately".
  //   3. Hari > 0: bila ada pilihan -> pickForDays (atau kosong); bila tanpa pilihan -> hitung angka dalam satuan yang ditanyakan
  //      (bulan dibulatkan ke bawah; hasil 0 -> kosong supaya pengguna ditanya).
  //   4. Kolom teks tanpa satuan di label dan phraseWhenUnitless -> kalimat bersatuan "30 days"/"30 hari"; selain itu angka polos.
  // Kalau diubah: bila Math.floor diganti Math.round, 20 hari ditanya dalam bulan menjadi "1" (membulatkan ke atas) yang berlebihan.
  // Hari dari pengaturan (null bila belum diisi).
  const days = noticePeriodDays(noticePeriod)
  // Hasil kosong: pengguna akan ditanya.
  const empty = { value: '', confidence: 0 }
  // Belum diisi: kosong.
  if (days === null) return empty
  // Label huruf kecil.
  const lower = String(label ?? '').toLowerCase()
  // Pilihan kolom: hanya teks yang tidak kosong.
  const options = Array.isArray(field.options) ? field.options.filter((o) => typeof o === 'string' && o.trim() !== '') : []
  // 0 hari (bisa langsung).
  if (days === 0) {
    // Ada pilihan: pilih padanan 0 hari, atau kosong.
    if (options.length > 0) return pickForZero(options) ?? empty
    // Angka "0" untuk label bersatuan, kolom number, atau pertanyaan "berapa lama"; selain itu "Immediately".
    const numeric = NOTICE_UNIT_LABEL.test(lower) || String(field.type) === 'number' || asksNoticeLength(lower)
    // Kembalikan jawaban (keyakinan 0.9).
    return { value: numeric ? '0' : IMMEDIATE_NOTICE_ANSWER, confidence: 0.9 }
  }
  // Hari positif dan ada pilihan: pilih padanan, atau kosong.
  if (options.length > 0) return pickForDays(options, days) ?? empty
  // Satuan yang ditanyakan dilihat dari label: "month"/"bulan" -> bulan; "week"/"minggu" -> minggu; selain itu hari (ternary bersarang).
  // Satuan dari label: bulan, minggu, atau hari (bawaan).
  const unit = lower.includes('month') || lower.includes('bulan') ? 'month' : lower.includes('week') || lower.includes('minggu') ? 'week' : 'day'
  // Hitung jumlah dalam satuan itu (bulan dan minggu dibulatkan ke bawah).
  const inUnit = unit === 'month' ? Math.floor(days / 30) : unit === 'week' ? Math.floor(days / 7) : days
  // Hasil 0 atau kurang (misalnya 20 hari ditanya dalam bulan): kosong, pengguna ditanya.
  if (inUnit <= 0) return empty
  // Apakah label sudah menyebut satuan.
  const hasUnitInLabel = NOTICE_UNIT_LABEL.test(lower)
  // Kolom teks tanpa satuan di label dan phraseWhenUnitless: tulis kalimat bersatuan.
  if (field.phraseWhenUnitless && !hasUnitInLabel && String(field.type) !== 'number') {
    // Bahasa label ditebak dari kata khas Indonesia (berapa, lama, masa, anda, kamu, "saat ini", pemberitahuan): bila ada -> "30 hari", jika tidak -> "30 days".
    // Tebak bahasa label dari kata khas Indonesia.
    const indonesian = /\b(?:berapa|lama|masa|anda|kamu|saat ini|pemberitahuan)\b/.test(lower)
    // Indonesia: "30 hari"; selain itu "30 days" (keyakinan 0.9).
    return { value: indonesian ? `${days} hari` : `${days} days`, confidence: 0.9 }
  }
  // Selain itu angka polos dalam satuan itu (keyakinan 0.9).
  return { value: String(inUnit), confidence: 0.9 }
}
