import { asksNoticeLength, isNoticePeriodQuestion } from './notice-period.js'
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

/** Jawaban yang berarti bisa mulai langsung. "not immediately" atau "tidak bisa segera" sengaja bukan (jangkar awal dan akhir). */
const IMMEDIATE_SAVED_RE =
  /^(?:(?:i can |saya |bisa |dapat |siap |available |ready to |ready |can )?(?:join |start |mulai |bergabung )?)?(?:immediate(?:ly)?|asap|as soon as possible|right away|segera|langsung|now|sekarang|no notice|tanpa notice|nol|nihil|none|0+)$/
const DURATION_SAVED_RE = /^(\d+(?:[.,]\d+)?)\s*(days?|hari|weeks?|minggu|months?|bulan)$/
const DAYS_PER_UNIT: Record<string, number> = { day: 1, days: 1, hari: 1, week: 7, weeks: 7, minggu: 7, month: 30, months: 30, bulan: 30 }
const PLAIN_NUMBER_RE = /^\d+(?:[.,]\d+)?$/

const cleanSaved = (answer: unknown): string =>
  String(answer ?? '')
    .toLowerCase()
    .replace(/[.!,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * Jawaban tersimpan sebagai jumlah hari: "Bisa segera", "Immediately", "ASAP", "0" jadi 0; "2 weeks", "1 bulan", "30 days" jadi 14, 30,
 * 30. Bentuk lain ("< 1 month", "Less than 1 month", "1-3 months", angka tanpa satuan selain 0) bukan satu hari yang pasti: null.
 */
export function savedNoticeDays(answer: unknown): number | null {
  const t = cleanSaved(answer)
  if (!t) return null
  if (IMMEDIATE_SAVED_RE.test(t)) return 0
  const m = DURATION_SAVED_RE.exec(t)
  if (!m) return null
  const n = Number(m[1].replace(',', '.'))
  return Number.isFinite(n) ? Math.round(n * (DAYS_PER_UNIT[m[2]] ?? 1)) : null
}

/** Kontrol yang dibaca aturan ini: bagian dari kontrol perencana. */
export type SavedNoticeControl = SettingsFactControl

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
  control: SavedNoticeControl,
  questionLabel: string,
  saved: string,
  matchesOption: (saved: string, options: string[]) => boolean = () => false
): string | null | undefined {
  if (control.kind === 'checkbox' || !isNoticePeriodQuestion(questionLabel)) return undefined
  const days = savedNoticeDays(saved)

  if (control.options.length > 0) {
    if (matchesOption(saved, control.options)) return undefined
    // Tidak cocok dengan pilihan mana pun: jawaban tersimpan yang bisa dibaca sebagai hari dipetakan ke pilihan yang sama dengan
    // aturan Pengaturan. Yang tidak bisa dibaca dibiarkan seperti dulu (tanpa padanan, jadi ditanyakan).
    return days === null ? undefined : noticeAnswerForControl(control, questionLabel, days)
  }

  if (isNumericField(control)) {
    if (PLAIN_NUMBER_RE.test(cleanSaved(saved))) return undefined
    return days === null ? null : noticeAnswerForControl(control, questionLabel, days)
  }

  // Teks bebas. "Berapa lama" dengan jawaban "langsung" ditulis "0", sama dengan aturan Pengaturan (UAT-053): angka sah di kolom teks
  // maupun kolom yang menolak huruf (Dealls). Pertanyaan "kapan bisa mulai" dan jawaban lain tetap kata-kata pengguna sendiri.
  if (days === 0 && asksNoticeLength(questionLabel.toLowerCase())) return '0'
  return undefined
}
