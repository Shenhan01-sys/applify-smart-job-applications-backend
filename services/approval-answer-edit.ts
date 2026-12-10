/**
 * services/approval-answer-edit.ts: aturan menyunting jawaban pada kartu persetujuan (halaman /approvals) oleh pengguna.
 *
 * PERAN FILE
 * Kartu seperti "Mengapa tertarik pada posisi ini ..." ditulis AI dan ditandai "Perlu dicek", tetapi dulu tidak bisa dibetulkan. File ini mendefinisikan: kartu mana yang BOLEH disunting
 * (bukan kartu berbasis Pengaturan Otomasi/Profil), cara memvalidasi isi permintaan sunting, cara mengganti satu kartu di daftar tersimpan, dan cara membaca kembali jawaban "mengapa tertarik" yang sudah disunting
 * (untuk dipakai perencana ekstensi). Kartu berbasis pengaturan (nama, email, telepon, gaji, ...) dihitung ulang dari pengaturan setiap dibaca, jadi sunting di kartu akan menyesatkan.
 * Status BEKU (UAT-062 lolos uji end-to-end): kodenya jangan diubah.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/approval.ts (prefix /api/approvals): rute PATCH /:id/answers memakai `parseAnswerEdit`, `applyAnswerEdit`; daftar pending memakai `markEditableAnswers`.
 * - api/routes/extension.ts memakai `editedInterestAnswer` (jawaban yang disunting dipakai saat mengisi formulir lewat ekstensi), dan services/extension-planner.ts mengimpor `isInterestQuestionLabel`.
 * - Memanggil services/approval-answers.service.ts (`standardQuestions`, tipe `ApprovalAnswer`) dan services/saved-answer-fit.ts (`isJobSpecificMotivation`).
 *
 * ANALOGI LARAVEL
 * Mirip FormRequest + Policy kecil: `parseAnswerEdit` = `rules()` (validasi), `isEditableAnswer` = `authorize()`/Policy, `applyAnswerEdit` = Service yang mengubah satu elemen array JSON di kolom model.
 *
 * DAFTAR ISI
 * - MAX_EDITED_ANSWER_LENGTH, MAX_QUESTION_LENGTH, USER_ANSWER_SOURCE: konstanta.
 * - settingsBasedQuestions, isSettingsBasedAnswer, isEditableAnswer, markEditableAnswers: penentu kartu yang boleh disunting.
 * - EditFailure, AnswerEditInput, cleanAnswerText, parseAnswerEdit: validasi sunting.
 * - applyAnswerEdit: mengganti satu kartu.
 * - COVER_LETTER_LABEL_RE, isInterestQuestionLabel, editedInterestAnswer: pembaca jawaban "mengapa tertarik".
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa kartu nama/email/telepon tidak boleh disunting di kartu? Kartu itu dihitung ulang dari Profil/Pengaturan dan formulir diisi dari sumber yang sama; sunting di kartu menyesatkan karena tidak berpengaruh.
 * 2. Kenapa kartu dicari dengan teks pertanyaan, bukan nomor urut? Penyegaran kartu di antara baca dan simpan bisa menggeser urutan; teks pertanyaan menjaga sunting tidak mendarat di kartu lain.
 * 3. Apa yang berubah pada kartu yang disunting? `source` menjadi 'user', `needs_review` false, keyakinan 1, dan catatan lama dibuang karena menjelaskan teks lama.
 */
// `standardQuestions(nama perusahaan)` dari approval-answers.service.ts: daftar kartu standar dan metadatanya (`display`, `requires`); `type ApprovalAnswer` = bentuk satu kartu jawaban (hanya tipe).
import { standardQuestions, type ApprovalAnswer } from './approval-answers.service.js'
// `isJobSpecificMotivation(label)` dari saved-answer-fit.ts: true bila label menanyakan motivasi khusus lowongan ("mengapa tertarik pada posisi ini").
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

// MAX_EDITED_ANSWER_LENGTH: jawaban sunting maksimal 4000 karakter (sama dengan batas potong jawaban teks panjang di perencana ekstensi). `MAX_QUESTION_LENGTH` (300) membatasi teks pertanyaan dari klien.
/** Batas panjang jawaban sunting. Sama dengan batas potong jawaban teks panjang di perencana ekstensi. */
export const MAX_EDITED_ANSWER_LENGTH = 4000
/** Batas panjang teks pertanyaan yang dikirim klien (sama dengan sanitizeClientAnswers). */
const MAX_QUESTION_LENGTH = 300

// USER_ANSWER_SOURCE: nilai `source` pada kartu yang ditulis pengguna sendiri. `as const` membuat tipenya literal 'user'. Penyegaran kartu saat dibaca tidak menimpa kartu bersumber ini.
/** Sumber kartu yang ditulis pengguna sendiri. */
export const USER_ANSWER_SOURCE = 'user' as const

// settingsBasedQuestions: himpunan teks kartu (`display`) yang berasal dari Pengaturan Otomasi/Profil: `standardQuestions('')` yang memiliki `requires`. Nama perusahaan kosong cukup karena teks kartu berbasis pengaturan tetap. Dibuat ulang tiap dipanggil (murah, daftar kecil).
/** Teks kartu yang berasal dari Pengaturan Otomasi atau Profil. Teks kartunya tetap, jadi nama perusahaan tidak perlu. */
const settingsBasedQuestions = (): Set<string> =>
  new Set(
    standardQuestions('')
      .filter((q) => q.requires)
      .map((q) => q.display)
  )

// isSettingsBasedAnswer: true bila `card.question` berupa string yang ada di himpunan di atas.
/** Kartu berbasis pengaturan: dihitung ulang dari Pengaturan Otomasi dan Profil, bukan teks bebas. */
export function isSettingsBasedAnswer(card: { question?: unknown }): boolean {
  return typeof card?.question === 'string' && settingsBasedQuestions().has(card.question)
}

// isEditableAnswer: true bila kartu berupa objek dengan `question` string dan BUKAN berbasis pengaturan.
/** Kartu yang boleh disunting pengguna di layar Persetujuan. */
export function isEditableAnswer(card: { question?: unknown }): boolean {
  return Boolean(card) && typeof card === 'object' && typeof card.question === 'string' && !isSettingsBasedAnswer(card)
}

// markEditableAnswers: menandai kartu mana yang boleh disunting pada baris persetujuan `pending`.
//
// Generik `<T extends Record<string, any>>`: berlaku untuk tipe baris apa pun. Parameter: `rows`. Nilai kembali: array baris baru; baris `pending` dengan `answers` array mendapat properti `editable_questions` (daftar teks pertanyaan yang boleh disunting).
// Hanya untuk layar: dihitung saat dikirim, tidak pernah disimpan. Sengaja kolom tersendiri pada baris, bukan penanda di dalam `answers`, supaya isi `answers` yang dikirim sama dengan yang tersimpan (lihat penyegaran kartu UAT-050).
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

// EditFailure: bentuk kegagalan: `ok: false` dengan `status` HTTP (400, 404, atau 422), `code` mesin, dan pesan Indonesia. Dibalikkan fungsi di bawah (bukan dilempar) supaya rute memetakannya ke jawaban HTTP.
export type EditFailure = { ok: false; status: 400 | 404 | 422; code: string; error: string }

// AnswerEditInput: masukan sunting yang sudah valid: teks pertanyaan dan jawaban baru.
export interface AnswerEditInput {
  question: string
  answer: string
}

// cleanAnswerText: membersihkan jawaban: samakan akhir baris (`\r\n?` jadi `\n`), buang karakter kontrol `[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]` (Postgres jsonb menolak `\u0000`), `trim`. Tab dan baris baru dipertahankan.
/** Buang karakter kontrol (jsonb Postgres menolak \u0000), samakan akhir baris, lalu pangkas ruang kosong di tepi. */
function cleanAnswerText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
}

// parseAnswerEdit: memvalidasi badan PATCH /api/approvals/:id/answers.
//
// Parameter: `body` (apa saja). Nilai kembali: `{ ok: true, question, answer }` atau `EditFailure`. Langkah: badan dipaksa objek; `question` harus string tidak kosong maksimal 300 karakter (400 `invalid_question`);
// `answer` harus string (400 `invalid_answer`); setelah dibersihkan tidak boleh kosong (400); maksimal 4000 karakter (400 `answer_too_long`). Fungsi murni.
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

// applyAnswerEdit: mengganti jawaban satu kartu pada daftar tersimpan.
//
// Parameter: `stored` (isi kolom `answers`), `input` (pertanyaan dan jawaban baru). Nilai kembali: `{ ok: true, answers, card }` (daftar baru dan kartu baru) atau `EditFailure` (404 `answer_not_found`, 422 `answer_not_editable`).
// Langkah: cari kartu dengan `question` persis sama (`findIndex`); tidak ada = 404; bukan kartu yang boleh disunting = 422; buang `note` dan `reason` lama lewat destructuring rest (`const { note: _note, reason: _reason, ...base } = kartu`);
// buat kartu baru dari `base` + `answer`, `source: 'user'`, `needs_review: false`, `confidence: 1`; ganti hanya elemen itu lewat `map`. Daftar asli tidak diubah (hasil array baru).
// Efek samping: tidak ada (penyimpanan dilakukan rute). Kalau diubah: bila kartu berbasis pengaturan boleh disunting, hasil sunting akan ditimpa penyegaran dan pengguna mengira jawabannya dipakai padahal tidak.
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

// COVER_LETTER_LABEL_RE: label surat lamaran ("cover letter", "surat lamaran", "message to hiring ..."): jalur sendiri, bukan jawaban "mengapa tertarik".
/** Surat lamaran dan sejenisnya punya jalur sendiri; hanya jawaban "mengapa tertarik" yang diisikan dari kartu. */
const COVER_LETTER_LABEL_RE = /\b(?:cover letter|surat lamaran|message to (?:the )?hiring)\b/i

// isInterestQuestionLabel: true bila label menanyakan alasan tertarik pada lowongan/perusahaan dan bukan surat lamaran.
/** Label kolom formulir yang menanyakan alasan tertarik pada lowongan atau perusahaan (bukan surat lamaran). */
export function isInterestQuestionLabel(label: unknown): boolean {
  return typeof label === 'string' && isJobSpecificMotivation(label) && !COVER_LETTER_LABEL_RE.test(label)
}

// editedInterestAnswer: mengambil jawaban "mengapa tertarik" yang disunting pengguna dari kartu persetujuan, siap dipakai perencana ekstensi.
//
// Parameter: `raw` (isi `answers`). Nilai kembali: teks jawaban (dipangkas, maks 4000 karakter) atau null bila kartunya tidak ada, belum disunting (`source !== 'user'`), atau kosong.
// Langkah: telusuri kartu; lewati yang bukan objek, yang bukan sumber 'user', yang tipe pertanyaan/jawabannya bukan string, yang berbasis pengaturan, atau yang labelnya bukan pertanyaan minat; kartu pertama yang lolos dan tidak kosong dikembalikan.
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
