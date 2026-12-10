/**
 * services/email-address.ts: validator alamat email tujuan lamaran (`apply_email`), sengaja ketat untuk mencegah email header injection.
 *
 * PERAN FILE
 * Jalur lamaran `email_direct` mengirim email lewat worker; alamat tujuan masuk ke header MIME `To:`. Bila alamat boleh berisi baris baru atau koma,
 * penyerang bisa menyisipkan header lain atau penerima tambahan (header injection). File ini menyediakan satu regex dan satu fungsi `isValidApplyEmail`
 * yang hanya menerima SATU alamat polos (tanpa nama tampilan, tanpa tanda kurung siku, hanya ASCII).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/queue-guard.ts (`isValidApplyEmail`, pemeriksaan sebelum baris antrean dibuat; dipanggil dari api/routes/queue.ts, api/routes/approval.ts,
 *   api/routes/automation.ts, dan api/routes/notifications.ts yang mengimpor queue-guard) dan services/apply-channel.ts (memilih alamat rekruter dari deskripsi lowongan,
 *   dipanggil lewat api/routes/jobs.ts dan api/routes/approval.ts), serta services/off-portal-save.service.ts.
 * - Worker punya salinan aturan yang sama di `worker/src/lib/emailAddress.ts` (komentar lama menjelaskan alasannya); kedua salinan berbagi daftar vektor tes.
 * - Frontend punya validasi setara di `src/lib/emailApply.ts` (`validateRecruiterEmail`).
 * - File ini tidak mengimpor apa pun.
 *
 * ANALOGI LARAVEL
 * Mirip aturan validasi `email:rfc,strict` pada `$request->validate()`, tetapi ditulis manual sebagai regex agar persis sama di backend dan worker.
 *
 * DAFTAR ISI
 * - APPLY_EMAIL_MAX_LENGTH: batas panjang total (254).
 * - APPLY_EMAIL_RE: regex yang mendefinisikan alamat sah.
 * - isValidApplyEmail(value): fungsi pengecek (type guard).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak memakai pustaka validasi email? Aturannya harus identik di backend dan worker dan bersifat lebih ketat dari standar (satu alamat polos saja);
 *    regex sendiri dengan daftar vektor tes bersama menjamin hasil yang sama di dua tempat.
 * 2. Kenapa spasi di pinggir tidak dipangkas, melainkan ditolak? Memperbaiki diam-diam bisa menyembunyikan data kotor; aturan ini menolak, bukan memperbaiki (tertulis di komentar lama).
 * 3. Apa yang terjadi kalau alamat berisi `\n`? Lookahead pertama memakai `.` yang tidak mencocokkan pemisah baris, dan kelas karakternya hanya ASCII aman, jadi ditolak.
 */
/**
 * Recipient address of an email_apply job.
 *
 * The worker puts `payload.apply_email` into the MIME `To:` header, so anything that can end the header line
 * (CR, LF, NEL U+0085, LS U+2028, PS U+2029, VT, FF and the other control characters) or add a second
 * recipient (comma, semicolon, space, angle brackets, quotes, comments) must never get through. A queue
 * row is created by whoever calls the API, so this check runs here (queue guard, HTTP 400) and again in the
 * worker (worker/src/lib/emailAddress.ts, same rule; the worker copy exists because rows can reach
 * automation_queue without passing this API). The two copies share one list of test vectors.
 *
 * Rule (RFC 5322 "lite": one plain addr-spec, no display name, no quoted or bracketed forms, ASCII only):
 *   - 1 to 254 characters in total, local part at most 64;
 *   - local part: dot-atom of letters, digits and `_ % + -`, no leading, trailing or doubled dot;
 *   - domain: two or more labels of letters, digits and inner hyphens (1 to 63 characters each), the last one
 *     letters only (2 to 63), so no IP literals, no single-label hosts and no internationalised (non-ASCII)
 *     names (write those in punycode);
 *   - no surrounding whitespace is trimmed: a padded value is rejected, not repaired.
 * The web UI (src/lib/emailApply.ts, validateRecruiterEmail) accepts the same set after trimming.
 */
/**
 * Panjang maksimum seluruh alamat (254 karakter, batas praktis alamat email). Dipakai di `isValidApplyEmail` sebagai pemeriksaan murah sebelum regex dijalankan.
 */
export const APPLY_EMAIL_MAX_LENGTH = 254

// Penjelasan regex `APPLY_EMAIL_RE`, bagian demi bagian:
// `^` ... `$`        seluruh teks harus cocok, tidak boleh ada sisa di depan atau belakang.
// `(?=.{1,254}$)`   lookahead (mengintip tanpa memakan karakter): total panjang 1 sampai 254 karakter.
// `(?=[^@]{1,64}@)` lookahead: sebelum tanda @ pertama ada 1 sampai 64 karakter bukan-@ (batas panjang bagian lokal).
// `[A-Za-z0-9_%+-]+` atom pertama bagian lokal: huruf, angka, `_`, `%`, `+`, `-` (satu atau lebih).
// `(?:\.[A-Za-z0-9_%+-]+)*` nol atau lebih "titik + atom" berikutnya; ini yang melarang titik di awal, di akhir, atau dua titik berurutan.
// `@`               pemisah bagian lokal dan domain.
// `(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+` satu atau lebih label domain berakhir titik; tiap label 1 sampai 63 karakter,
//                   diawali dan diakhiri huruf/angka, boleh berisi tanda hubung di tengah.
// `[A-Za-z]{2,63}`  label terakhir (TLD) hanya huruf, 2 sampai 63 karakter, sehingga IP literal dan host satu label tidak lolos.
// Lookaheads bound the total (254) and the local part (64) before the structure is matched. `.` does not
// match line terminators, so the first lookahead alone already rejects CR, LF, U+2028 and U+2029; the
// character classes below are ASCII-only anyway.
export const APPLY_EMAIL_RE =
  /^(?=.{1,254}$)(?=[^@]{1,64}@)[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/  // pola alamat email ketat: tanpa spasi, koma, atau baris baru (lihat penjelasan di atas)

/**
 * isValidApplyEmail: true hanya bila `value` adalah string yang tepat satu alamat email polos menurut aturan di atas.
 *
 * Parameter: `value` bertipe `unknown` (bisa apa saja karena berasal dari JSON permintaan). Nilai kembali: boolean.
 * Sintaks `value is string` pada tipe kembalian adalah type guard TypeScript: bila fungsi mengembalikan true, TypeScript memperlakukan `value` sebagai string
 * di cabang pemanggil, jadi pemanggil tidak perlu cast.
 *
 * Langkah kerja: (1) cek `typeof value === 'string'`; (2) cek panjang <= 254 (murah, menolak string raksasa sebelum regex); (3) `APPLY_EMAIL_RE.test(value)`.
 * Efek samping: tidak ada. Catatan: regex tanpa flag `g`, sehingga `.test` tidak menyimpan state `lastIndex` antar panggilan.
 * Kalau diubah: melonggarkan kelas karakter (misalnya mengizinkan spasi, koma, atau `<`) membuka celah header injection di header MIME `To:`.
 */
/** True only for a string that is exactly one plain email address (see the rule above). */
// Urutan pemeriksaan memakai `&&` (berhenti di syarat pertama yang salah), sehingga `.length` dan `.test` hanya dijalankan bila `value` memang string.
export function isValidApplyEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= APPLY_EMAIL_MAX_LENGTH && APPLY_EMAIL_RE.test(value)  // harus string, paling panjang 254 karakter, dan cocok dengan pola
}
