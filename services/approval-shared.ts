/**
 * services/approval-shared.ts: konstanta dan satu fungsi kecil yang dipakai bersama oleh urusan "persetujuan" (approval).
 *
 * PERAN FILE
 * Persetujuan (`approval_requests`) adalah gerbang human-in-the-loop: lamaran hanya dikirim bila pengguna menyetujuinya di /approvals. Beberapa modul butuh angka dan
 * kode alasan yang sama (masa berlaku 24 jam, batas klaim macet, alasan log "tidak terkirim"). File ini menampungnya di satu tempat tanpa mengimpor modul proyek
 * lain, supaya tidak terjadi impor melingkar (A mengimpor B dan B mengimpor A) antara rute dan layanan.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/approval.ts mengimpor `APPROVAL_TTL_MS` (dipakai saat membuat persetujuan baru: `expires_at = sekarang + 24 jam`) dan mengekspornya lagi.
 * - services/approval-claim-recovery.ts memakai semua konstanta alasan, `EXTENSION_CLAIM_STALE_MS`, `CONFIRMED_BY_USER`, dan `freshApprovalId` (api/routes/approval.ts).
 * - services/manual-submit-guard.ts, services/rerun-guard.ts (memakai `RESOLVED_UNSENT_REASONS`), services/extension-runner.ts, dan services/extension-sweep.ts
 *   juga mengimpornya (rute: api/routes/approval.ts dan api/routes/extension.ts).
 * - File ini hanya memakai modul bawaan Node `crypto`.
 *
 * ANALOGI LARAVEL
 * Mirip class `Constants` atau file `config/approval.php` yang berisi angka dan label bersama, ditambah satu helper kecil (mirip `Str::uuid()`, tetapi deterministik).
 *
 * DAFTAR ISI
 * - APPROVAL_TTL_MS: masa berlaku persetujuan (24 jam).
 * - EXTENSION_CLAIM_STALE_MS: umur klaim kirim ekstensi sebelum dianggap macet (2 menit).
 * - ABANDONED_REASON, USER_NOT_SENT_REASON, USER_CLOSED_REASON: kode alasan di `details.reason` log.
 * - RESOLVED_UNSENT_REASONS: himpunan dari ketiga alasan di atas.
 * - CONFIRMED_BY_USER: penanda log sukses yang ditulis atas pernyataan pengguna.
 * - freshApprovalId(oldApprovalId): id persetujuan baru yang deterministik.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa id persetujuan baru dibuat deterministik, bukan `crypto.randomUUID()`? Agar satu persetujuan lama hanya bisa melahirkan satu persetujuan baru;
 *    bila permintaan "ulangi" terkirim dua kali, id yang dihasilkan sama, sehingga insert kedua bentrok di kunci utama (kode Postgres 23505) dan dijawab 409
 *    oleh services/approval-claim-recovery.ts, bukan membuat persetujuan kedua.
 * 2. Apakah ini UUID versi 5 yang sebenarnya? Bukan. UUID v5 sejati memakai SHA-1 dan namespace; di sini memakai SHA-256 lalu hanya MENIRU bentuk (bit versi dan varian), jadi tetap tampak sebagai UUID valid di kolom bertipe uuid.
 * 3. Kenapa file ini tidak mengimpor apa-apa dari proyek? Untuk menghindari impor melingkar, seperti tertulis di komentar lama.
 */
import crypto from 'crypto'  // modul `crypto` bawaan Node.js; dipakai membuat hash SHA-256 untuk id persetujuan baru

/**
 * Nilai yang dipakai bersama oleh rute persetujuan, pemulihan klaim, dan penjaga kirim manual. Berkas ini sengaja
 * tidak mengimpor apa pun dari proyek, supaya tidak membuat impor melingkar antara rute dan layanan.
 */

// Rumus: 24 jam x 60 menit x 60 detik x 1000 milidetik = 86.400.000 ms. Satuan milidetik dipilih karena dipakai bersama `Date.now()` dan `Date`.
// Kalau diubah: memendekkan angka ini membuat persetujuan cepat kedaluwarsa (pengguna sering baru membuka /approvals berjam-jam kemudian); memperpanjang membuat tautan lama tetap bisa dipakai.
/** Masa berlaku permintaan persetujuan sejak dibuat: 24 jam. Frontend menyebutnya lewat `APPROVAL_VALID_HOURS`. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000

// Klaim = penanda bahwa ekstensi sedang mengerjakan kirim untuk persetujuan ini (supaya tidak dikirim dua kali). 2 * 60 * 1000 = 120.000 ms (2 menit).
// Kalau diubah: terlalu kecil membuat klaim yang sebenarnya masih berjalan dianggap macet dan dilepas; terlalu besar membuat pengguna menunggu lama sebelum bisa mengulang.
/** Klaim kirim ekstensi yang lebih muda dari ini dianggap masih berjalan; yang lebih tua dianggap macet. */
export const EXTENSION_CLAIM_STALE_MS = 2 * 60 * 1000

// Tiga kode alasan berikut disimpan di kolom JSON `details.reason` pada tabel `application_logs`. Penjaga lain (rerun-guard, manual-submit-guard) membacanya untuk tahu
// bahwa persetujuan sudah diselesaikan pengguna tanpa terkirim, sehingga pengguna boleh meminta persetujuan baru.
/** `details.reason` pada log `incomplete` yang menandai klaim lama dilepas oleh `create_fresh_approval`. */
export const ABANDONED_REASON = 'abandoned_locked_claim'
/** Pengguna menyatakan lamaran belum terkirim dan meminta persetujuan baru ("Belum terkirim, ulangi"). */
export const USER_NOT_SENT_REASON = 'user_not_sent'
/** Pengguna menutup persetujuan yang hasil kirimnya tidak pasti ("Tutup"). */
export const USER_CLOSED_REASON = 'user_closed'
// `ReadonlySet<string>` = tipe himpunan yang hanya bisa dibaca. `new Set([...])` membuat himpunan unik; pemanggil memakai `.has(alasan)` untuk mengecek cepat apakah suatu alasan termasuk "diselesaikan tanpa terkirim".
/** Alasan log yang berarti persetujuan ini sudah diselesaikan pengguna tanpa terkirim. */
export const RESOLVED_UNSENT_REASONS: ReadonlySet<string> = new Set([ABANDONED_REASON, USER_NOT_SENT_REASON, USER_CLOSED_REASON])

// Menandai bahwa status "terkirim" berasal dari pernyataan pengguna ("saya sudah mengirimnya"), bukan konfirmasi dari sistem (worker/ekstensi). Berguna untuk audit dan statistik.
/** `details.confirmed_by` pada log success yang ditulis atas pernyataan pengguna, bukan konfirmasi sistem. */
export const CONFIRMED_BY_USER = 'user'

/**
 * freshApprovalId: membuat id persetujuan baru dari id persetujuan lama, tanpa angka acak.
 *
 * Parameter: `oldApprovalId` = id persetujuan lama (UUID dalam bentuk teks). Nilai kembali: string UUID berformat 8-4-4-4-12 heksadesimal.
 * Dipakai services/approval-claim-recovery.ts saat membuat persetujuan baru ("Belum terkirim, ulangi").
 *
 * Langkah kerja:
 * 1. Hitung SHA-256 dari teks `applify:fresh-approval:<id huruf kecil>` (awalan menjadi "namespace" agar tidak bentrok dengan hash lain). `.toLowerCase()` memastikan huruf besar/kecil tidak mengubah hasil.
 * 2. Ambil 16 byte pertama (UUID = 128 bit = 16 byte).
 * 3. `bytes[6] = (bytes[6] & 0x0f) | 0x50`: kosongkan 4 bit atas byte ke-7 lalu isi dengan 5 (penanda "versi 5").
 * 4. `bytes[8] = (bytes[8] & 0x3f) | 0x80`: kosongkan 2 bit atas byte ke-9 lalu isi `10` (penanda "varian RFC 4122").
 * 5. Ubah byte ke heksadesimal dan susun menjadi 8-4-4-4-12 dengan tanda hubung.
 *
 * Kasus tepi: input yang sama selalu menghasilkan keluaran yang sama (itulah tujuannya). Efek samping: tidak ada.
 * Kalau diubah: mengganti hash dengan angka acak membuat permintaan "ulangi" ganda melahirkan dua persetujuan; mengubah awalan teks mengubah semua id turunan (id lama yang sudah tersimpan tidak lagi cocok).
 */
/** UUID deterministik (bentuk v5) dari id persetujuan lama: satu persetujuan hanya bisa melahirkan satu persetujuan baru. */
export function freshApprovalId(oldApprovalId: string): string {
  // `.digest()` tanpa argumen menghasilkan `Buffer` (data biner); `.subarray(0, 16)` mengambil 16 byte pertama sebagai tampilan (tanpa menyalin).
  const bytes = crypto.createHash('sha256').update(`applify:fresh-approval:${oldApprovalId.toLowerCase()}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50  // byte ke-7: nibble tinggi diatur ke 5 (versi UUID 5)
  bytes[8] = (bytes[8] & 0x3f) | 0x80  // byte ke-9: dua bit teratas diatur ke 10 (varian RFC 4122)
  // `Buffer.from(bytes)` menyalin ke Buffer baru agar `.toString('hex')` tersedia; hasilnya 32 karakter heksadesimal.
  const hex = Buffer.from(bytes).toString('hex')
  // `slice(a, b)` memotong teks dari indeks a sampai sebelum b: 8, 4, 4, 4, 12 karakter, dipisah tanda hubung membentuk format UUID.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}
