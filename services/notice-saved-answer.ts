/*
 * =====================================================================================================
 * services/notice-saved-answer.ts  |  MENYESUAIKAN JAWABAN TERSIMPAN UNTUK PERTANYAAN MASA PEMBERITAHUAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Pengguna bisa menjawab pertanyaan "notice period" di kartu persetujuan (jawaban tersimpan di tabel
 *   `user_form_answers`) walau kolom `notice_period` di Pengaturan kosong. Jawaban tersimpan itu berupa teks bebas
 *   ("Bisa segera"), padahal kolom formulir portal bisa menolak huruf (hanya angka) atau punya pilihan tetap
 *   ("< 1 Month", "Can join ASAP"). File ini menerjemahkan jawaban tersimpan menjadi jumlah hari, lalu memakai aturan
 *   yang sama dengan Pengaturan (notice-period.ts) agar jawabannya cocok dengan bentuk kolom.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-planner.ts (perencana pengisian formulir ekstensi Chrome, rute
 *   POST /api/extension/plan-form di api/routes/extension.ts) lewat adaptSavedNoticeAnswer(). File ini memanggil
 *   services/notice-period.ts (isNoticePeriodQuestion, asksNoticeLength) dan services/settings-fact-precedence.ts
 *   (noticeAnswerForControl). Tes: tests/notice-saved-answer-uat053.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip sebuah "transformer" / accessor yang mengubah nilai tersimpan menjadi bentuk yang cocok sebelum dikirim ke
 *   form tujuan. Seluruh fungsinya murni (tanpa database).
 *
 * DAFTAR ISI
 *   IMMEDIATE_SAVED_RE, DURATION_SAVED_RE, DAYS_PER_UNIT, PLAIN_NUMBER_RE   pola dan tabel satuan
 *   cleanSaved()                 merapikan teks jawaban tersimpan
 *   savedNoticeDays()            jawaban tersimpan -> jumlah hari (atau null)
 *   SavedNoticeControl, isNumericField()   bentuk kontrol formulir dan deteksi kolom angka
 *   adaptSavedNoticeAnswer()     fungsi utama: hasil undefined / null / teks
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa "Bisa segera" harus diubah?
 *   J: Dealls (kasus UAT) menolak huruf di kolom notice period ("Please input in numbers only"), dan radio ESB tidak
 *      punya pilihan bertuliskan "Bisa segera". Jawaban itu dikonversi ke 0 hari lalu dipetakan ke pilihan/angka.
 *   T: Apa arti hasil `undefined` dan `null` dari adaptSavedNoticeAnswer?
 *   J: undefined = aturan tidak berlaku, pakai jawaban tersimpan apa adanya. null = jawaban tersimpan tidak muat di
 *      kontrol ini dan tidak bisa dikonversi pasti, jadi kontrol dijadikan pertanyaan untuk pengguna. Teks = pakai teks ini.
 *   T: Mengapa "not immediately" tidak dianggap 0 hari?
 *   J: IMMEDIATE_SAVED_RE memakai jangkar awal dan akhir (`^...$`) dan hanya mengizinkan awalan tertentu, sehingga
 *      penyangkalan tidak ikut cocok.
 */
// notice-period.ts: isNoticePeriodQuestion(label) = apakah label menanyakan masa pemberitahuan; asksNoticeLength(label) =
// apakah yang ditanya "berapa lama" (bukan "kapan bisa mulai").
import { asksNoticeLength, isNoticePeriodQuestion } from './notice-period.js'
// settings-fact-precedence.ts: noticeAnswerForControl(kontrol, label, hari) = jawaban masa pemberitahuan menurut bentuk
// kontrol (angka, select, radio, teks). SettingsFactControl = bentuk kontrol yang dibaca aturan (`import type` inline).
import { noticeAnswerForControl, type SettingsFactControl } from './settings-fact-precedence.js'

// STATUS UAT-053: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/notice-saved-answer-uat053.test.ts) | E2E BELUM
//
// Jawaban tersimpan untuk pertanyaan masa pemberitahuan, saat `notice_period` di Pengaturan kosong. Aturan UAT-053 dan UAT-054
// (`notice-period.ts`, `settings-fact-precedence.ts`) hanya bekerja bila Pengaturan terisi; pengguna yang menjawab di kartu persetujuan
// (responden UAT) hanya punya jawaban tersimpan, dan jawaban itu dipakai apa adanya. Dua bentuk nyata dari produksi (3 Des 2026):
//   1. Dealls "Berapa lama masa pemberitahuan (notice period) Anda di perusahaan saat ini?": kolom bertipe teks tetapi menolak huruf
//      ("Please input in numbers/decimals only."). Jawaban tersimpan "Bisa segera" (disimpan dari pertanyaan radio ESB) terketik di sana.
//   2. Dealls ESB radio "How long is your notice period?" (< 1 Month | 1 Month | > 1 Month | Can join ASAP): jawaban tersimpan "Bisa
//      segera" tidak cocok dengan pilihan mana pun, jadi pertanyaannya ditanyakan lagi walau jawabannya sudah diketahui.
// Fungsi di sini murni: membaca jawaban tersimpan sebagai jumlah hari, lalu memakai aturan jawaban yang sama dengan Pengaturan.

// Regex jawaban tersimpan yang berarti "bisa mulai langsung" (0 hari). Bentuk umum: `^ [awalan opsional] [kata kerja opsional]
// [kata kunci langsung] $`:
//   awalan opsional   : "i can ", "saya ", "bisa ", "dapat ", "siap ", "available ", "ready to ", "ready ", "can "
//   kata kerja opsional: "join ", "start ", "mulai ", "bergabung "
//   kata kunci langsung: immediate(ly), asap, "as soon as possible", "right away", segera, langsung, now, sekarang,
//                        "no notice", "tanpa notice", nol, nihil, none, atau satu/lebih angka nol (`0+`).
// `(?:...)` = kelompok tanpa menangkap; `?` = opsional; `$` = harus habis di situ. Contoh cocok: "bisa segera", "i can
// join immediately", "asap", "0". Tidak cocok: "not immediately", "tidak bisa segera" (awalan "not"/"tidak" tidak dikenal).
/** Jawaban yang berarti bisa mulai langsung. "not immediately" atau "tidak bisa segera" sengaja bukan (jangkar awal dan akhir). */
const IMMEDIATE_SAVED_RE =
  /^(?:(?:i can |saya |bisa |dapat |siap |available |ready to |ready |can )?(?:join |start |mulai |bergabung )?)?(?:immediate(?:ly)?|asap|as soon as possible|right away|segera|langsung|now|sekarang|no notice|tanpa notice|nol|nihil|none|0+)$/
// Regex durasi "angka + satuan": `(\d+(?:[.,]\d+)?)` = bilangan bulat atau desimal (titik atau koma), `\s*` = spasi opsional,
// lalu satuan Inggris/Indonesia (day(s), hari, week(s), minggu, month(s), bulan). Hasil grup 1 = angka, grup 2 = satuan.
const DURATION_SAVED_RE = /^(\d+(?:[.,]\d+)?)\s*(days?|hari|weeks?|minggu|months?|bulan)$/
// Tabel konversi satuan ke hari (Record = objek kunci->nilai). Bulan dianggap 30 hari, minggu 7 hari.
const DAYS_PER_UNIT: Record<string, number> = { day: 1, days: 1, hari: 1, week: 7, weeks: 7, minggu: 7, month: 30, months: 30, bulan: 30 }
// Angka polos tanpa satuan ("30" atau "1,5"). Dipakai untuk mengenali jawaban yang sudah berupa angka (mis. "14").
const PLAIN_NUMBER_RE = /^\d+(?:[.,]\d+)?$/

// Merapikan jawaban tersimpan: null jadi '', huruf kecil, buang tanda baca akhir (`[.!,;]+$`), spasi berulang jadi satu, trim.
const cleanSaved = (answer: unknown): string =>
  String(answer ?? '')  // null atau undefined menjadi teks kosong
    .toLowerCase()  // huruf kecil
    .replace(/[.!,;]+$/g, '')  // buang tanda baca di akhir
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi pinggir

/**
 * Jawaban tersimpan sebagai jumlah hari: "Bisa segera", "Immediately", "ASAP", "0" jadi 0; "2 weeks", "1 bulan", "30 days" jadi 14, 30,
 * 30. Bentuk lain ("< 1 month", "Less than 1 month", "1-3 months", angka tanpa satuan selain 0) bukan satu hari yang pasti: null.
 */
export function savedNoticeDays(answer: unknown): number | null {
  // Langkah: (1) rapikan teks; kosong -> null; (2) cocok IMMEDIATE_SAVED_RE -> 0; (3) cocok DURATION_SAVED_RE -> angka x hari
  // per satuan, dibulatkan (`Math.round`; koma desimal diganti titik agar bisa dibaca Number); (4) bentuk lain -> null.
  // Contoh: "2 weeks" -> 14, "1 bulan" -> 30, "Bisa segera" -> 0, "< 1 month" -> null (bukan hari yang pasti).
  // Kalau diubah: mengganti 30 hari/bulan mengubah seluruh konversi bulan -> hari.
  const t = cleanSaved(answer)
  // Teks kosong: tidak ada jawaban, null.
  if (!t) return null
  // "Bisa segera" dan sejenisnya: 0 hari.
  if (IMMEDIATE_SAVED_RE.test(t)) return 0
  // Coba cocokkan pola angka + satuan.
  const m = DURATION_SAVED_RE.exec(t)
  // Tidak cocok: bukan durasi (misalnya "< 1 month"), null.
  if (!m) return null
  // Ubah angka (koma desimal menjadi titik) ke Number.
  const n = Number(m[1].replace(',', '.'))
  // Hari = angka x hari per satuan, dibulatkan; bukan angka hingga: null.
  return Number.isFinite(n) ? Math.round(n * (DAYS_PER_UNIT[m[2]] ?? 1)) : null
}

/** Kontrol yang dibaca aturan ini: bagian dari kontrol perencana. */
// Alias tipe: kontrol yang dibaca aturan ini sama dengan SettingsFactControl (kind, inputType, options, role, inputMode, ...).
export type SavedNoticeControl = SettingsFactControl

// Kolom hanya-angka: input type=number, role spinbutton (ARIA), atau inputMode numeric/decimal (keyboard angka di ponsel).
const isNumericField = (c: SavedNoticeControl): boolean => c.inputType === 'number' || c.role === 'spinbutton' || c.inputMode === 'numeric' || c.inputMode === 'decimal'

/**
 * Sesuaikan jawaban tersimpan `saved` untuk pertanyaan masa pemberitahuan pada kontrol ini. Hasil:
 *   - `undefined`: aturan ini tidak berlaku (bukan pertanyaan masa pemberitahuan, kotak centang, atau jawaban tersimpan sudah muat);
 *     perencana memakai jawaban tersimpan seperti biasa.
 *   - teks: pakai nilai ini, bukan jawaban tersimpan.
 *   - `null`: jawaban tersimpan tidak muat di kontrol ini dan tidak bisa diubah dengan pasti; kontrol menjadi pertanyaan untuk pengguna.
 * `matchesOption` memberi tahu apakah jawaban tersimpan sudah cocok dengan salah satu pilihan (pencocok longgar milik perencana).
 */
export function adaptSavedNoticeAnswer(
  control: SavedNoticeControl,  // kontrol formulir
  questionLabel: string,  // label pertanyaan
  saved: string,  // jawaban tersimpan
  matchesOption: (saved: string, options: string[]) => boolean = () => false  // fungsi pencocok pilihan (bawaan: tidak pernah cocok)
): string | null | undefined {
  // Langkah kerja:
  //   1. Kotak centang atau bukan pertanyaan masa pemberitahuan -> undefined (aturan tidak berlaku).
  //   2. `days` = jawaban tersimpan dalam hari (null bila tak bisa dipastikan).
  //   3. Kontrol punya pilihan (select/radio): bila jawaban tersimpan sudah cocok salah satu pilihan -> undefined (pakai
  //      apa adanya); bila tidak, dan `days` diketahui -> petakan ke pilihan lewat noticeAnswerForControl; bila `days`
  //      tidak diketahui -> undefined (dibiarkan seperti dulu: tanpa padanan, jadi ditanyakan).
  //   4. Kolom angka: jawaban sudah angka polos -> undefined; `days` tidak diketahui -> null (tidak muat, tanya pengguna);
  //      selain itu -> angka hasil noticeAnswerForControl.
  //   5. Teks bebas: bila jawabannya "langsung" (0 hari) dan pertanyaannya "berapa lama" -> '0'; selain itu undefined.
  // Kalau diubah: menghapus langkah 4 membuat kolom angka Dealls kembali menerima teks "Bisa segera" dan ditolak portal.
  if (control.kind === 'checkbox' || !isNoticePeriodQuestion(questionLabel)) return undefined
  // Jawaban tersimpan dalam hari (null bila tak bisa dipastikan).
  const days = savedNoticeDays(saved)

  // Kontrol punya pilihan (select atau radio).
  if (control.options.length > 0) {
    // Jawaban tersimpan sudah cocok salah satu pilihan: biarkan (undefined, dipakai apa adanya).
    if (matchesOption(saved, control.options)) return undefined
    // Tidak cocok dengan pilihan mana pun: jawaban tersimpan yang bisa dibaca sebagai hari dipetakan ke pilihan yang sama dengan
    // aturan Pengaturan. Yang tidak bisa dibaca dibiarkan seperti dulu (tanpa padanan, jadi ditanyakan).
    return days === null ? undefined : noticeAnswerForControl(control, questionLabel, days)
  }

  if (isNumericField(control)) {
    // Sudah angka polos: biarkan.
    if (PLAIN_NUMBER_RE.test(cleanSaved(saved))) return undefined
    // Tak bisa dibaca sebagai hari: null (jangan isi); selain itu angka hasil aturan Pengaturan.
    return days === null ? null : noticeAnswerForControl(control, questionLabel, days)
  }

  // Teks bebas. "Berapa lama" dengan jawaban "langsung" ditulis "0", sama dengan aturan Pengaturan (UAT-053): angka sah di kolom teks
  // maupun kolom yang menolak huruf (Dealls). Pertanyaan "kapan bisa mulai" dan jawaban lain tetap kata-kata pengguna sendiri.
  if (days === 0 && asksNoticeLength(questionLabel.toLowerCase())) return '0'
  // Selain itu: biarkan (undefined).
  return undefined
}
