/**
 * ============================================================================
 * services/uuid.ts : pemeriksa bentuk UUID
 * ============================================================================
 *
 * PERAN FILE
 * File kecil berisi satu fungsi, `isUuid`, yang mengecek apakah sebuah nilai berbentuk UUID
 * (contoh: 123e4567-e89b-12d3-a456-426614174000). Kolom `id` di banyak tabel Supabase/Postgres
 * bertipe `uuid`. Kalau string yang bukan UUID (misalnya "abc") dikirim ke kolom itu, Postgres melempar
 * galat sintaks dan backend jadi menjawab 500. Dengan memeriksa bentuknya lebih dulu, backend bisa
 * menolak dengan 400 yang rapi sebelum kueri ke database dijalankan.
 *
 * POSISI DI ALUR APPLIFY (pemakai)
 * - api/routes/approval.ts memakai `isUuid` di dua tempat:
 *   1) hook `preHandler` yang berlaku untuk semua rute /api/approvals/:id/...
 *      (mis. POST /api/approvals/:id/approve, POST /api/approvals/:id/regenerate). Id bukan UUID dijawab 400
 *      `invalid_id`.
 *   2) validasi `application_id` pada body permintaan (jawaban 400 `invalid_application_id`).
 * - services/extension-lease.ts, services/extension-sweep.ts, services/in-app-notifications.service.ts
 *   (layanan jalur ekstensi dan notifikasi dalam aplikasi) memakainya untuk menyaring id sebelum kueri.
 * File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * Mirip aturan validasi `'id' => 'uuid'` pada `$request->validate()` di Laravel, atau route constraint
 * `->whereUuid('id')` di routes/web.php.
 *
 * DAFTAR ISI
 * - UUID_RE : regex pola UUID (tidak diekspor)
 * - isUuid(value) : type guard, true bila `value` string berbentuk UUID
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Apakah regex ini memeriksa versi UUID (v1, v4, v7)?
 * J: Tidak. Hanya bentuk 8-4-4-4-12 karakter heksadesimal. UUID versi apa pun lolos, dan juga string yang
 *    bentuknya cocok tetapi tidak sah menurut standar versi/varian (mis. aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa).
 *    Tujuannya hanya mencegah galat sintaks di Postgres, bukan membuktikan id itu ada.
 * T: Kenapa tidak cukup mengandalkan galat dari database?
 * J: Galat Postgres ("invalid input syntax for type uuid") bocor sebagai 500 dengan teks galat database. Itu
 *    pernah terjadi (lihat komentar di api/routes/approval.ts). Validasi di depan menjawab 400 yang bersih.
 */

// Regex = pola teks. Penjelasan bagian per bagian:
//   ^                 awal string (tidak boleh ada karakter di depan)
//   [0-9a-f]{8}       tepat 8 karakter heksadesimal (angka 0-9 atau huruf a-f)
//   -                 tanda hubung literal
//   [0-9a-f]{4}       tepat 4 heksadesimal, diulang tiga kali dengan tanda hubung di antaranya
//   [0-9a-f]{12}      tepat 12 heksadesimal di kelompok terakhir
//   $                 akhir string (tidak boleh ada sisa karakter)
//   flag i            tidak membedakan huruf besar/kecil, jadi "ABC..." dan "abc..." sama-sama lolos
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * True hanya untuk string berbentuk UUID (8-4-4-4-12 heksadesimal). Dipakai sebelum id masuk ke kueri Postgres.
 *
 * Parameter : `value` bertipe `unknown` (boleh apa saja: string, angka, undefined, objek dari body request).
 * Kembali   : boolean. Tipe kembalian `value is string` adalah "type guard" TypeScript: bila hasilnya true,
 *             kompilator menganggap `value` bertipe `string` di cabang `if` pemanggil, jadi pemanggil tidak
 *             perlu `as string` lagi.
 * Langkah   : 1) pastikan `typeof value === 'string'` (angka, null, undefined langsung false);
 *             2) cocokkan dengan UUID_RE lewat `.test()`.
 * Efek samping: tidak ada (fungsi murni).
 * Kalau diubah: melonggarkan regex (mis. menghapus `$`) membuat id dengan sisa karakter lolos dan galat
 *             Postgres 500 muncul lagi; memperketat (mis. mewajibkan versi 4) menolak UUID sah dari sumber lain.
 */
export function isUuid(value: unknown): value is string {
  // Benar hanya bila bertipe string dan cocok pola UUID; selain itu false. Kalau diubah: tanpa cek tipe string, RegExp.test mengubah angka atau objek menjadi teks dan hasilnya bisa menyesatkan.
  return typeof value === 'string' && UUID_RE.test(value)
}
