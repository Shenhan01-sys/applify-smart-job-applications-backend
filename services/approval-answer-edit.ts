import { standardQuestions, type ApprovalAnswer } from './approval-answers.service.js'
import { isJobSpecificMotivation } from './saved-answer-fit.js'

// STATUS UAT-062: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (kartu persetujuan Manatal Team Online IT Tester (Yogyakarta), jawaban disunting lalu terkirim, persetujuan cd5d59ff, bukti vault 51) | BEKU: jangan ubah
/**
 * Sunting jawaban formulir pada kartu persetujuan (UAT-062). Kartu "Mengapa tertarik pada posisi ini ..." ditulis AI dan
 * ditandai "Perlu dicek", tetapi dulu tidak punya cara untuk dibetulkan: pengguna hanya bisa menyetujui apa adanya atau menolak.
 *
 * Aturan:
 *   - Hanya kartu yang BUKAN hasil Pengaturan Otomasi atau Profil yang boleh disunting. Kartu berbasis pengaturan (nama, email,
 *     telepon, gaji, ...) dihitung ulang dari pengaturan setiap kali dibaca dan formulir diisi dari pengaturan yang sama
 *     (UAT-050, UAT-054), jadi sunting di kartu akan menyesatkan. Untuk itu pengguna mengubah Profil atau Pengaturan Agen.
 *   - Sunting menyimpan satu kartu: source 'user', needs_review false, keyakinan 1, catatan lama dibuang (catatan itu
 *     menjelaskan teks lama). Penanda angka pengalaman dihitung ulang oleh pemanggil terhadap teks baru.
 *   - Penyegaran kartu saat dibaca (refreshApprovalAnswers) tidak menimpa kartu source 'user'.
 */

/** Batas panjang jawaban sunting. Sama dengan batas potong jawaban teks panjang di perencana ekstensi. */
export const MAX_EDITED_ANSWER_LENGTH = 4000
/** Batas panjang teks pertanyaan yang dikirim klien (sama dengan sanitizeClientAnswers). */
const MAX_QUESTION_LENGTH = 300

/** Sumber kartu yang ditulis pengguna sendiri. */
export const USER_ANSWER_SOURCE = 'user' as const

/** Teks kartu yang berasal dari Pengaturan Otomasi atau Profil. Teks kartunya tetap, jadi nama perusahaan tidak perlu. */
const settingsBasedQuestions = (): Set<string> =>
  new Set(
    standardQuestions('')
      .filter((q) => q.requires)
      .map((q) => q.display)
  )

/** Kartu berbasis pengaturan: dihitung ulang dari Pengaturan Otomasi dan Profil, bukan teks bebas. */
export function isSettingsBasedAnswer(card: { question?: unknown }): boolean {
  return typeof card?.question === 'string' && settingsBasedQuestions().has(card.question)
}

/** Kartu yang boleh disunting pengguna di layar Persetujuan. */
export function isEditableAnswer(card: { question?: unknown }): boolean {
  return Boolean(card) && typeof card === 'object' && typeof card.question === 'string' && !isSettingsBasedAnswer(card)
}

/**
 * Daftar teks pertanyaan kartu yang boleh disunting pada baris pending (`editable_questions`). Hanya untuk layar: dihitung saat
 * dikirim, tidak pernah disimpan. Sengaja kolom tersendiri di baris, bukan penanda di dalam `answers`: isi `answers` yang
 * dikirim ke layar tetap sama dengan yang tersimpan (lihat penyegaran kartu UAT-050).
 */
export function markEditableAnswers<T extends Record<string, any>>(rows: T[]): T[] {
  const settingsBased = settingsBasedQuestions()
  return rows.map((row) => {
    if (row?.status !== 'pending' || !Array.isArray(row.answers)) return row
    const editable_questions = row.answers
      .filter((card: any) => card && typeof card === 'object' && typeof card.question === 'string' && !settingsBased.has(card.question))
      .map((card: any) => card.question as string)
    return { ...row, editable_questions }
  })
}

export type EditFailure = { ok: false; status: 400 | 404 | 422; code: string; error: string }

export interface AnswerEditInput {
  question: string
  answer: string
}

/** Buang karakter kontrol (jsonb Postgres menolak \u0000), samakan akhir baris, lalu pangkas ruang kosong di tepi. */
function cleanAnswerText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
}

/** Periksa isi PATCH /api/approvals/:id/answers: `question` dan `answer` harus teks, jawaban tidak kosong dan tidak melebihi batas. */
export function parseAnswerEdit(body: unknown): ({ ok: true } & AnswerEditInput) | EditFailure {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (typeof b.question !== 'string' || !b.question.trim() || b.question.length > MAX_QUESTION_LENGTH) {
    return { ok: false, status: 400, code: 'invalid_question', error: 'Pertanyaan yang disunting tidak valid' }
  }
  if (typeof b.answer !== 'string') {
    return { ok: false, status: 400, code: 'invalid_answer', error: 'Jawaban harus berupa teks' }
  }
  const answer = cleanAnswerText(b.answer)
  if (!answer) {
    return { ok: false, status: 400, code: 'invalid_answer', error: 'Jawaban tidak boleh kosong' }
  }
  if (answer.length > MAX_EDITED_ANSWER_LENGTH) {
    return { ok: false, status: 400, code: 'answer_too_long', error: 'Jawaban terlalu panjang (maksimal 4.000 karakter)' }
  }
  return { ok: true, question: b.question, answer }
}

/**
 * Ganti jawaban satu kartu pada daftar tersimpan. Kartu dicari dengan teks pertanyaannya (persis), bukan nomor urut, supaya
 * penyegaran kartu di antara baca dan simpan tidak membuat sunting mendarat di kartu lain. Daftar lain tidak berubah.
 */
export function applyAnswerEdit(
  stored: unknown,
  input: AnswerEditInput
): { ok: true; answers: ApprovalAnswer[]; card: ApprovalAnswer } | EditFailure {
  const list = Array.isArray(stored) ? (stored as any[]) : []
  const index = list.findIndex((c) => c && typeof c === 'object' && c.question === input.question)
  if (index < 0) {
    return { ok: false, status: 404, code: 'answer_not_found', error: 'Jawaban untuk pertanyaan itu tidak ditemukan di persetujuan ini' }
  }
  if (!isEditableAnswer(list[index])) {
    return {
      ok: false,
      status: 422,
      code: 'answer_not_editable',
      error: 'Jawaban ini diambil dari Profil atau Pengaturan Agen. Ubah di sana, bukan di kartu.',
    }
  }
  // note menjelaskan teks lama; reason hanya penanda layar.
  const { note: _note, reason: _reason, ...base } = list[index] as Record<string, unknown>
  const card = { ...base, answer: input.answer, source: USER_ANSWER_SOURCE, needs_review: false, confidence: 1 } as unknown as ApprovalAnswer
  return { ok: true, answers: list.map((c, i) => (i === index ? card : c)) as ApprovalAnswer[], card }
}

/** Surat lamaran dan sejenisnya punya jalur sendiri; hanya jawaban "mengapa tertarik" yang diisikan dari kartu. */
const COVER_LETTER_LABEL_RE = /\b(?:cover letter|surat lamaran|message to (?:the )?hiring)\b/i

/** Label kolom formulir yang menanyakan alasan tertarik pada lowongan atau perusahaan (bukan surat lamaran). */
export function isInterestQuestionLabel(label: unknown): boolean {
  return typeof label === 'string' && isJobSpecificMotivation(label) && !COVER_LETTER_LABEL_RE.test(label)
}

/**
 * Jawaban "mengapa tertarik" yang disunting pengguna pada kartu persetujuan, siap dipakai perencana ekstensi. Null bila
 * kartunya tidak ada, belum disunting, atau kosong.
 */
export function editedInterestAnswer(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null
  for (const card of raw) {
    if (!card || typeof card !== 'object' || (card as any).source !== USER_ANSWER_SOURCE) continue
    if (typeof (card as any).question !== 'string' || typeof (card as any).answer !== 'string') continue
    if (isSettingsBasedAnswer(card) || !isInterestQuestionLabel((card as any).question)) continue
    const text = (card as any).answer.trim()
    if (text) return text.slice(0, MAX_EDITED_ANSWER_LENGTH)
  }
  return null
}
