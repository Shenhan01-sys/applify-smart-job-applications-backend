/**
 * services/extension-answers.ts: menyimpan jawaban dari panel Ekstensi Browser ke "bank jawaban" pengguna (tabel `user_form_answers`).
 *
 * PERAN FILE
 * Saat formulir meminta jawaban yang belum diketahui Applify, pengguna mengetiknya di panel ekstensi. Ekstensi mengirim daftar jawaban ke `POST /api/extension/answers`.
 * File ini memvalidasi seluruh kiriman (tidak dipercaya), menghitung ulang kunci pertanyaan dari label, menolak jawaban untuk kolom rahasia (kata sandi, PIN, OTP, kartu), lalu menyimpan satu baris per pertanyaan (upsert).
 * Jawaban persetujuan (syarat, privasi) disimpan dengan kunci yang terikat ke persetujuan lamaran ini, bukan di bank umum yang dipakai ulang.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/extension.ts, rute POST /api/extension/answers (`saveExtensionAnswers`, `parseExtensionAnswers`).
 * - Memanggil services/extension-planner.ts (`cleanLine`, `questionKey`, `isSecretLabel`, `consentAnswerKey`, `isConsentAnswerLabel`, `invalidatePlannerContextCache`) dan services/extension-runner.ts
 *   (`ExtensionRunnerError`, `isUuid`, `verifyExtensionApproval`: memastikan persetujuan milik pengguna dan masih sah). Tipe `GuardDb` dari services/queue-guard.ts.
 * - Tabel: `user_form_answers` (kunci unik `(user_id, question_key)`). Baris yang sama dengan yang ditulis halaman Persetujuan frontend (`saveAnswers`).
 *
 * ANALOGI LARAVEL
 * Mirip FormRequest (validasi) + Service yang memanggil `UserFormAnswer::upsert($rows, ['user_id', 'question_key'], ['answer', ...])`. Penolakan kolom rahasia = aturan validasi kustom.
 *
 * DAFTAR ISI
 * - EXT_MAX_ANSWERS, EXT_MAX_ANSWER_CHARS, MAX_LABEL_CHARS, ANSWERS_TABLE: konstanta.
 * - isRecord, cleanAnswer: pembantu.
 * - ExtensionAnswerRow: bentuk baris yang ditulis.
 * - parseExtensionAnswers(raw, userId, now, approvalId?): validasi dan pembentukan baris.
 * - saveExtensionAnswers(db, userId, input, now): simpan ke database.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa kunci kiriman klien tidak dipercaya? Klien bisa mengirim kunci sembarang untuk menimpa jawaban lain; kunci selalu dihitung ulang dari label dengan `questionKey` yang sama dengan perencana, worker, dan frontend.
 * 2. Apa yang terjadi jika satu jawaban tidak sah? Seluruh kiriman ditolak sebelum menulis apa pun (validasi dulu semua, baru tulis).
 * 3. Kenapa jawaban persetujuan tidak masuk bank umum? Persetujuan ("setuju syarat") hanya berlaku untuk lamaran itu; kunci terikat persetujuan (`consentAnswerKey`) mencegah dipakai ulang di lowongan lain dan oleh worker.
 */
// Dari extension-planner.ts: `cleanLine` (pembersih teks satu baris), `consentAnswerKey` (kunci terikat persetujuan), `invalidatePlannerContextCache` (buang cache konteks pengguna), `isConsentAnswerLabel` (label persetujuan?), `isSecretLabel` (label kolom rahasia?), `questionKey` (kunci pertanyaan dari label).
import {
  cleanLine,  // pembersih teks satu baris
  consentAnswerKey,  // pembuat kunci jawaban persetujuan
  invalidatePlannerContextCache,  // batalkan cache konteks planner
  isConsentAnswerLabel,  // apakah label berupa persetujuan (syarat, privasi)
  isSecretLabel,  // apakah label berupa kolom rahasia
  questionKey,  // pembuat kunci pertanyaan dari label
} from './extension-planner.js'
// Dari extension-runner.ts: kelas galat dengan status HTTP, `isUuid` (pemeriksa UUID), `verifyExtensionApproval` (memastikan persetujuan sah untuk pengguna).
import { ExtensionRunnerError, isUuid, verifyExtensionApproval } from './extension-runner.js'
// Tipe klien database sempit yang dipakai penjaga (hanya tipe; hilang saat kompilasi).
import type { GuardDb } from './queue-guard.js'

/**
 * Jawaban dari panel ekstensi (`POST /api/extension/answers`) -> bank jawaban `user_form_answers`.
 *
 * Baris yang sama persis dengan yang ditulis halaman Persetujuan (frontend `saveAnswers`): satu baris per pertanyaan,
 * kunci unik `(user_id, question_key)`, `question_key = questionKey(label)`. Fungsi `questionKey` adalah yang dipakai
 * perencana (harus sama persis dengan worker dan frontend); kunci kiriman klien tidak dipercaya, kunci selalu dihitung
 * ulang dari label. Jawaban untuk pertanyaan rahasia (kata sandi, PIN, OTP, kartu) ditolak: bank jawaban tidak boleh
 * menyimpannya.
 * Butir bertanda `kind: 'file'` (pertanyaan unggah manual) dilewati: tidak ada yang bisa diketik dan tidak disimpan.
 */

// Paling banyak 30 jawaban per permintaan (mencegah muatan terlalu besar).
export const EXT_MAX_ANSWERS = 30
// Panjang jawaban maksimum 2000 karakter.
export const EXT_MAX_ANSWER_CHARS = 2000
// Panjang label maksimum 400 karakter, sama dengan batas kolom `question_label` di migrasi.
/** Batas kolom `question_label` (database/migrations/2026-11-23_user_form_answers.sql). */
const MAX_LABEL_CHARS = 400
// Nama tabel bank jawaban.
const ANSWERS_TABLE = 'user_form_answers'

// Type guard objek biasa: `typeof === 'object'`, bukan null, bukan array. `v is Record<string, unknown>` memberi tahu TypeScript tipe sesudah pemeriksaan.
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// cleanAnswer: membuang karakter kontrol berbahaya lalu `trim`. Regex `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]` = karakter kontrol 0-8, vertical tab (0b), form feed (0c), 0e-1f, dan DEL (7f);
// tab (09), baris baru (0a), dan carriage return (0d) sengaja TIDAK dibuang agar jawaban esai tetap punya baris. Flag `g` = semua kemunculan.
/** Teks jawaban: karakter kontrol dibuang (baris baru dan tab tetap), spasi tepi dipangkas. */
const cleanAnswer = (raw: string): string => raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()

// ExtensionAnswerRow: satu baris yang akan ditulis ke `user_form_answers`: user_id, question_key, question_label, answer, updated_at (ISO).
export interface ExtensionAnswerRow {
  user_id: string  // pemilik jawaban
  question_key: string  // kunci pertanyaan (dari label)
  question_label: string  // label pertanyaan asli
  answer: string  // isi jawaban
  updated_at: string  // waktu pembaruan (ISO)
}

/**
 * parseExtensionAnswers: memvalidasi dan mengubah kiriman mentah menjadi baris database. Fungsi murni (tidak menyentuh database).
 *
 * Parameter: `raw` (daftar jawaban dari klien), `userId`, `now`, `approvalId` (opsional; bila ada, jawaban persetujuan diberi kunci terikat). Nilai kembali: array `ExtensionAnswerRow` tanpa duplikat kunci.
 * Langkah kerja:
 * 1. `raw` harus array tidak kosong (400 `invalid_answers`) dan maksimal 30 butir (400 `too_many_answers`).
 * 2. Untuk tiap butir: harus objek; butir `kind: 'file'` dilewati (tidak ada yang diketik); `value` harus string; panjang <= 2000 (400 `answer_too_long`).
 * 3. Label dibersihkan `cleanLine` (maks 400), kunci = `questionKey(label)`. Label atau kunci kosong atau `__proto__` ditolak (cegah prototype pollution pada objek).
 * 4. Label rahasia ditolak (400 `secret_question`).
 * 5. Jawaban kosong dilewati (bukan galat; panel boleh mengirim seluruh daftar).
 * 6. Jawaban persetujuan + ada `approvalId` memakai `consentAnswerKey(approvalId, key)`; selain itu memakai `key` biasa.
 * 7. `Map` per kunci: butir dengan kunci sama menimpa yang sebelumnya (yang terakhir menang); hasil = `[...byKey.values()]`.
 * Efek samping: tidak ada. Kalau diubah: bila penolakan kolom rahasia dihapus, kata sandi yang diketik pengguna bisa tersimpan di bank jawaban.
 */
/** Validasi seluruh kiriman lebih dulu: tidak ada yang ditulis bila salah satu jawaban tidak sah. */
export function parseExtensionAnswers(raw: unknown, userId: string, now: Date, approvalId?: string): ExtensionAnswerRow[] {
  if (!Array.isArray(raw) || raw.length === 0) {  // bukan larik atau kosong
    throw new ExtensionRunnerError(400, 'invalid_answers', 'answers harus berupa daftar jawaban yang tidak kosong')  // 400: jawaban tidak sah
  }
  if (raw.length > EXT_MAX_ANSWERS) {  // lebih dari batas per permintaan
    throw new ExtensionRunnerError(400, 'too_many_answers', `Paling banyak ${EXT_MAX_ANSWERS} jawaban per permintaan`)  // 400: terlalu banyak jawaban
  }
  const byKey = new Map<string, ExtensionAnswerRow>()  // peta kunci ke baris (kunci ganda: yang terakhir menang)
  for (const item of raw) {  // tiap kiriman
    if (!isRecord(item)) throw new ExtensionRunnerError(400, 'invalid_answers', 'Setiap jawaban harus berupa objek {key, label, value}')  // bukan objek: 400
    // Pertanyaan berkas ("Unggah CV secara manual") tidak punya isian: pengguna mengunggahnya sendiri di tab lowongan.
    if (item.kind === 'file') continue
    if (typeof item.value !== 'string') throw new ExtensionRunnerError(400, 'invalid_answers', 'value jawaban harus berupa teks')  // nilai bukan teks: 400
    const answer = cleanAnswer(item.value)  // jawaban bersih
    if (answer.length > EXT_MAX_ANSWER_CHARS) {  // terlalu panjang
      throw new ExtensionRunnerError(400, 'answer_too_long', `Setiap jawaban paling panjang ${EXT_MAX_ANSWER_CHARS} karakter`)  // 400: jawaban terlalu panjang
    }
    const label = cleanLine(item.label, MAX_LABEL_CHARS)  // label bersih
    const key = questionKey(label)  // kunci pertanyaan
    // `key === '__proto__'` ditolak karena menjadi kunci objek/Map dapat memicu prototype pollution (kunci khusus JavaScript).
    if (!label || !key || key === '__proto__') {
      throw new ExtensionRunnerError(400, 'invalid_answers', 'Setiap jawaban harus punya label pertanyaan')  // 400: label wajib ada
    }
    if (isSecretLabel(label)) {  // kolom rahasia (kata sandi, PIN, OTP, kartu)
      throw new ExtensionRunnerError(400, 'secret_question', 'Jawaban untuk kolom rahasia (kata sandi, PIN, OTP, kartu) tidak disimpan. Isi sendiri di halaman.')  // 400: tidak disimpan
    }
    // Jawaban kosong berarti belum dijawab: dilewati, bukan galat (panel boleh mengirim seluruh daftar).
    if (!answer) continue
    // Jawaban persetujuan (syarat, privasi, setuju) hanya berlaku untuk persetujuan lamaran ini: disimpan dengan kunci
    // terikat, bukan di bank umum yang dipakai ulang di lowongan lain dan oleh worker.
    // Operator ternary dalam: bila ada `approvalId` DAN label berupa persetujuan, pakai kunci terikat persetujuan; selain itu kunci biasa. `approvalId &&` bernilai string kosong/undefined (salah) bila tidak ada.
    const storedKey = approvalId && isConsentAnswerLabel(label) ? consentAnswerKey(approvalId, key) : key
    byKey.set(storedKey, { user_id: userId, question_key: storedKey, question_label: label, answer, updated_at: now.toISOString() })  // simpan baris (kunci terikat persetujuan bila jawaban persetujuan)
  }
  return [...byKey.values()]  // kembalikan semua baris
}

/**
 * saveExtensionAnswers: menyimpan jawaban dari panel ekstensi.
 *
 * Parameter: `db` (klien Supabase), `userId`, `input` ({ approvalId, answers }), `now`. Nilai kembali: `{ saved: jumlah }`.
 * Langkah kerja:
 * 1. `approvalId` harus UUID (400 `invalid_id`).
 * 2. `parseExtensionAnswers` (validasi semua jawaban; gagal = tidak menulis).
 * 3. `verifyExtensionApproval`: persetujuan harus milik pengguna dan sah; bila tidak, lempar galatnya.
 * 4. Tidak ada baris untuk disimpan = `{ saved: 0 }`.
 * 5. UPSERT ke `user_form_answers`. Padanan SQL: `INSERT INTO user_form_answers (...) VALUES (...) ON CONFLICT (user_id, question_key) DO UPDATE SET answer = EXCLUDED.answer, question_label = ..., updated_at = ...`.
 * 6. Galat tabel tidak ada (42P01 atau PGRST205) = 503 `answers_unavailable`; galat lain = 500 `answers_save_failed`.
 * 7. Batalkan cache konteks perencana milik pengguna agar `planForm` berikutnya membaca jawaban baru.
 * Efek samping: MENULIS `user_form_answers` dan membuang cache memori perencana. Kalau diubah: bila langkah 7 dibuang, ekstensi bisa terus melihat jawaban lama selama 90 detik (umur cache).
 */
export async function saveExtensionAnswers(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  input: { approvalId: unknown; answers: unknown },  // id persetujuan dan jawaban mentah dari panel
  now: Date = new Date()  // waktu (bawaan sekarang)
): Promise<{ saved: number }> {  // hasil: jumlah jawaban tersimpan
  if (!isUuid(input.approvalId)) {  // id persetujuan bukan UUID
    throw new ExtensionRunnerError(400, 'invalid_id', 'approvalId tidak valid')  // 400: id tidak valid
  }
  const rows = parseExtensionAnswers(input.answers, userId, now, input.approvalId)  // validasi dan ubah menjadi baris

  const check = await verifyExtensionApproval(db, { userId, approvalId: input.approvalId, now })  // pastikan persetujuan milik pengguna dan masih sah
  if ('code' in check) throw new ExtensionRunnerError(check.statusCode, check.code, check.error)  // tidak sah: lempar galatnya

  if (rows.length === 0) return { saved: 0 }  // tidak ada baris: tidak ada yang disimpan

  // `let error: { code?: string } | null = null`: variabel galat yang diisi dari hasil upsert atau dari `catch`. Galat tak terduga (exception) ditandai kode 'exception' lalu diperlakukan sebagai gagal simpan.
  let error: { code?: string } | null = null
  try {  // coba simpan
    // Padanan SQL: `INSERT INTO user_form_answers (user_id, question_key, question_label, answer, updated_at) VALUES ...
    // ON CONFLICT (user_id, question_key) DO UPDATE SET question_label = EXCLUDED.question_label, answer =
    // EXCLUDED.answer, updated_at = EXCLUDED.updated_at`.
    const res = await db.from(ANSWERS_TABLE).upsert(rows, { onConflict: 'user_id,question_key' })  // upsert semua baris sekaligus
    error = res?.error ?? null  // ambil galat bila ada
  } catch {  // galat tak terduga
    error = { code: 'exception' }  // tandai kode exception
  }
  if (error) {  // ada galat
    if (error.code === '42P01' || error.code === 'PGRST205') {  // kode tabel tidak ada: 503
      throw new ExtensionRunnerError(503, 'answers_unavailable', 'Fitur jawaban tersimpan belum aktif di database.')  // 503: fitur belum aktif
    }
    throw new ExtensionRunnerError(500, 'answers_save_failed', 'Jawaban belum bisa disimpan. Coba lagi.')  // galat lain: 500
  }
  // Jawaban baru mengubah fakta yang dipakai planner. Batalkan cache konteks pengguna ini agar planForm berikutnya
  // membaca user_form_answers lagi (dan tidak memakai salinan lama dari cache).
  invalidatePlannerContextCache(userId)
  return { saved: rows.length }  // kembalikan jumlah tersimpan
}
