/**
 * services/empty-json-body.ts: penjaga kecil agar permintaan POST/PUT berformat JSON tetapi TANPA isi tidak ditolak Fastify.
 *
 * PERAN FILE
 * Fastify (pustaka server HTTP yang dipakai backend) menganggap permintaan ber-header `Content-Type: application/json` dengan badan kosong sebagai
 * galat 400. Beberapa tombol frontend memang mengirim permintaan seperti itu (tidak ada data yang perlu dikirim). File ini memasang satu hook
 * (kait) yang membuang header `Content-Type` bila badannya jelas kosong, sehingga permintaan dianggap "tanpa badan" biasa dan rute menerima `request.body === undefined`.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipasang sekali saat server dinyalakan di api/index.ts (`installEmptyJsonBodyGuard(app)`), jadi berlaku untuk SEMUA rute di bawah api/routes/*
 *   (approval, extension, oauth, sessions, dan seterusnya), bukan untuk satu rute saja.
 * - Tidak memanggil modul proyek lain. Hanya memakai tipe `FastifyInstance` dari fastify.
 *
 * ANALOGI LARAVEL
 * Mirip global middleware (`app/Http/Kernel.php`, daftar `$middleware`) yang mengubah header request sebelum sampai ke Controller.
 * `app.addHook('onRequest', ...)` kira-kira setara middleware "before" yang berjalan pada setiap permintaan.
 *
 * DAFTAR ISI
 * - isEmptyJsonRequest(headers): fungsi murni, true bila JSON + Content-Length 0.
 * - installEmptyJsonBodyGuard(app): memasang hook `onRequest` pada aplikasi Fastify.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak memperbaiki frontend saja agar tidak mengirim JSON kosong? Itu juga bisa, tetapi komentar lama menyebut beberapa tombol sempat
 *    gagal di production; menambal di server membuat semua klien aman sekaligus (alasan pilihan ini selain itu tidak tercatat di kode).
 * 2. Apakah badan JSON yang berisi tetap diparsing normal? Ya. Hook hanya bertindak bila `content-length` persis `'0'`; selain itu header dibiarkan
 *    dan pengurai JSON bawaan Fastify yang bekerja.
 * 3. Apa yang terjadi bila baris `delete request.headers['content-type']` dihapus? Permintaan kosong kembali ditolak Fastify dengan 400 FST_ERR_CTP_EMPTY_JSON_BODY.
 */
// `FastifyInstance` = tipe objek aplikasi Fastify (setara objek `$app` Laravel). `import type` berarti hanya dipakai untuk pengecekan tipe dan hilang saat kompilasi.
import type { FastifyInstance } from 'fastify'

/**
 * Fastify menolak POST/PUT ber-`Content-Type: application/json` tanpa isi dengan 400 FST_ERR_CTP_EMPTY_JSON_BODY.
 * Beberapa tombol frontend (Hubungkan Gmail, Putuskan semua perangkat, tes WhatsApp) sempat mengirim permintaan
 * seperti itu, sehingga gagal di production (24 Nov 2026). Kait ini membuang header Content-Type bila badan
 * jelas kosong (Content-Length 0), jadi rute menerima badan `undefined` seperti permintaan tanpa isi biasa.
 * Pengurai JSON bawaan (dengan perlindungan __proto__) tetap dipakai untuk semua badan yang berisi.
 */
/**
 * isEmptyJsonRequest: memutuskan apakah sebuah permintaan adalah "JSON tetapi kosong".
 *
 * Parameter: `headers` = objek header HTTP (huruf kecil semua kuncinya di Fastify/Node). Nilainya bisa `string`, `string[]`, atau `undefined`.
 * Nilai kembali: `true` bila `Content-Type` diawali `application/json` DAN `Content-Length` sama dengan `'0'`; selain itu `false`.
 * Efek samping: tidak ada (fungsi murni, mudah dites).
 *
 * Langkah kerja:
 * 1. Ambil `content-type`, ubah ke string huruf kecil (`?? ''` = pakai string kosong bila header tidak ada).
 * 2. `startsWith('application/json')` sengaja dipakai (bukan `===`) karena header sering membawa tambahan seperti `; charset=utf-8`.
 * 3. Bandingkan `content-length` dengan string `'0'` (nilai header selalu string, bukan angka).
 *
 * Kalau diubah: bila syarat `content-length === '0'` dibuang, header JSON pada badan yang berisi ikut dihapus dan data pengguna tidak terbaca.
 * Permintaan dengan `Transfer-Encoding: chunked` tidak membawa `content-length`, jadi tidak dianggap kosong oleh fungsi ini.
 */
export function isEmptyJsonRequest(headers: Record<string, string | string[] | undefined>): boolean {
  const type = String(headers['content-type'] ?? '').toLowerCase()  // tipe konten dalam huruf kecil
  return type.startsWith('application/json') && headers['content-length'] === '0'  // tipe JSON dan panjang isi tepat 0
}

/**
 * installEmptyJsonBodyGuard: memasang hook `onRequest` yang membuang header `content-type` pada permintaan JSON kosong.
 *
 * Parameter: `app` = instance Fastify yang akan dipasangi hook. Nilai kembali: tidak ada (`void`).
 * Efek samping: mengubah `request.headers` (menghapus `content-type`) untuk permintaan yang cocok; hook terdaftar selama server hidup.
 *
 * Langkah kerja:
 * 1. `app.addHook('onRequest', ...)` = daftarkan fungsi yang dipanggil di awal siklus permintaan, SEBELUM Fastify mengurai badan.
 * 2. Di dalam hook, bila `isEmptyJsonRequest(request.headers)` benar, hapus header `content-type` dengan `delete`.
 * 3. Tanpa header `content-type`, Fastify tidak mencoba mengurai JSON dan badan menjadi `undefined`.
 *
 * Kalau diubah: memindahkan hook ke fase lain (misalnya `preHandler`) terlalu terlambat, karena penolakan 400 terjadi saat badan diurai, sebelum `preHandler`.
 */
export function installEmptyJsonBodyGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (request) => {  // pasang hook `onRequest` yang mengubah header permintaan
    // Hook berjalan di awal siklus (`onRequest`), sebelum badan diurai. Menghapus header membuat Fastify melewati pengurai JSON untuk permintaan ini.
    if (isEmptyJsonRequest(request.headers)) delete request.headers['content-type']
  })
}
