/**
 * Sakelar dan batas waktu untuk semua pengiriman notifikasi keluar (Kapso WhatsApp, Resend email, Telegram).
 *
 * Aturan:
 *   - Pengiriman ke pengguna (WhatsApp, email, OTP) HANYA berjalan bila `NOTIFICATIONS_ENABLED` persis bernilai
 *     `true`. Bawaannya mati: nilai kosong, `1`, `TRUE`, atau `yes` tidak mengaktifkan.
 *   - Saat `NODE_ENV=test`, atau saat berkas dijalankan oleh `node --test` memakai `process.env` sungguhan, tidak ada
 *     pengiriman sama sekali, apa pun isi `.env`. Uji yang menyuntikkan `env` sendiri tidak terkena aturan kedua.
 *   - Setiap `fetch` keluar memakai `AbortSignal.timeout(NOTIFY_FETCH_TIMEOUT_MS)` supaya penyedia yang macet tidak
 *     menahan permintaan pengguna.
 *
 * ============================================================================
 * KOMENTAR DOKUMENTASI TAMBAHAN (untuk sidang)
 * ============================================================================
 *
 * PERAN FILE
 * "Saklar pengaman" untuk semua notifikasi keluar. Tanpa saklar ini, menjalankan tes atau server lokal bisa
 * ikut mengirim WhatsApp/email sungguhan ke pengguna. File ini berisi fungsi kecil yang menjawab: "apakah
 * boleh mengirim notifikasi sekarang?", plus pembatas waktu tunggu (timeout) dan pembuat kode galat generik.
 *
 * POSISI DI ALUR APPLIFY
 * Dipakai oleh:
 * - api/routes/notifications.ts : `GET /api/notifications/status` (melaporkan `notificationsEnabled`) dan
 *   `POST /api/notifications/whatsapp/test` (jawab 503 `notifications_disabled` bila saklar mati);
 * - services/kapso-whatsapp.service.ts : sebelum mengirim pesan WhatsApp/OTP lewat Kapso, dan untuk timeout
 *   plus kode galat (dipakai rute /api/notifications/whatsapp/request-otp dan /whatsapp/test);
 * - services/notification-dispatcher.service.ts : sebelum mengirim email Resend dan WhatsApp status lamaran
 *   (dipakai POST /api/notifications/application-status dan POST /api/internal/notifications/application-status);
 * - services/notifications.service.ts : `isTestRuntime` untuk Telegram;
 * - services/worker-wake.ts : `isTestRuntime` agar tes tidak membangunkan worker sungguhan.
 * File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * Mirip `config('mail.default') = 'log'` atau `Mail::fake()` / `Notification::fake()` di Laravel: satu tempat
 * yang mematikan pengiriman asli di lingkungan tertentu. Bedanya di sini sakelarnya variabel env
 * `NOTIFICATIONS_ENABLED`.
 *
 * DAFTAR ISI
 * - NOTIFY_FETCH_TIMEOUT_MS : batas waktu tunggu 5000 ms untuk setiap panggilan keluar
 * - Env (tipe) : bentuk objek env
 * - isTestRuntime(env) : apakah proses sedang berjalan sebagai tes
 * - notificationsEnabled(env) : apakah pengiriman diizinkan
 * - notifyTimeoutSignal() : membuat sinyal pembatal fetch setelah 5 detik
 * - networkErrorCode(provider, err) : kode galat generik yang aman dikirim ke klien
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa nilai `TRUE` atau `1` tidak mengaktifkan notifikasi?
 * J: Pengecekannya `=== 'true'` persis (hanya `trim()`, tanpa mengubah huruf). Ini sengaja ketat agar notifikasi
 *    tidak menyala karena salah ketik; bawaannya mati.
 * T: Kenapa ada dua cara mendeteksi tes?
 * J: `NODE_ENV=test` dan `NODE_TEST_CONTEXT` (variabel yang diisi runner `node --test`). Cara kedua hanya
 *    berlaku bila `env === process.env`, yakni saat kode memakai env proses sungguhan. Tes yang menyuntikkan
 *    objek `env` buatan sendiri (untuk menguji jalur kirim dengan penyedia palsu) tidak terkena aturan itu.
 * T: Apa gunanya timeout 5 detik?
 * J: Kalau Kapso/Resend/Telegram macet, permintaan pengguna tidak ikut menggantung; fetch dibatalkan dan
 *    dilaporkan sebagai kode `<provider>_timeout`.
 */

/**
 * Batas waktu tunggu (milidetik) untuk setiap `fetch` notifikasi keluar.
 * Kalau diubah: angka lebih kecil lebih cepat menyerah tetapi lebih sering salah menganggap penyedia macet;
 * angka lebih besar menahan permintaan pengguna lebih lama saat penyedia lambat.
 */
export const NOTIFY_FETCH_TIMEOUT_MS = 5000

// Alias tipe: kamus string ke string atau undefined, bentuk `process.env`.
type Env = Record<string, string | undefined>

/**
 * True saat proses berjalan sebagai uji, sehingga tidak boleh mengirim apa pun ke jaringan.
 *
 * Parameter : `env` kamus env; bawaan `process.env`.
 * Kembali   : boolean.
 * Langkah   : 1) `NODE_ENV` (setelah trim + huruf kecil) sama dengan 'test' -> true;
 *             2) bila tidak, true hanya bila `env` adalah objek `process.env` yang sama persis (`===` membandingkan
 *                referensi, bukan isi) DAN `NODE_TEST_CONTEXT` terisi (diisi Node saat `node --test`).
 * Kalau diubah: menghapus syarat `env === process.env` membuat tes yang memberi env buatan ikut terkunci
 *             sehingga jalur kirim tidak bisa diuji.
 */
export function isTestRuntime(env: Env = process.env): boolean {
  // NODE_ENV bernilai test: sedang menjalankan tes.
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'test') return true
  // Atau lingkungan proses asli dengan penanda konteks pengujian bawaan Node (NODE_TEST_CONTEXT): juga tes.
  return env === process.env && Boolean(process.env.NODE_TEST_CONTEXT)
}

/**
 * True hanya bila `NOTIFICATIONS_ENABLED=true` dan proses bukan uji.
 *
 * Parameter : `env` kamus env; bawaan `process.env`.
 * Kembali   : boolean; false bila tes, atau variabel kosong/bukan persis 'true'.
 * Kalau diubah: mengganti `=== 'true'` menjadi pengecekan longgar (mis. 'yes', '1') membuat notifikasi bisa
 *             menyala tanpa sengaja; mengubah bawaan menjadi aktif berarti server lokal bisa mengirim pesan nyata.
 */
export function notificationsEnabled(env: Env = process.env): boolean {
  // Saat tes: notifikasi selalu mati.
  if (isTestRuntime(env)) return false
  // Hidup hanya bila NOTIFICATIONS_ENABLED tepat bernilai "true".
  return (env.NOTIFICATIONS_ENABLED ?? '').trim() === 'true'
}

/**
 * Buat `AbortSignal` yang otomatis membatalkan `fetch` setelah NOTIFY_FETCH_TIMEOUT_MS.
 * `AbortSignal.timeout(ms)` adalah API standar Node/browser; `fetch(url, { signal })` lalu melempar
 * galat bernama 'TimeoutError' bila waktu habis. Dipakai oleh Kapso, Resend, dan Telegram.
 */
export function notifyTimeoutSignal(): AbortSignal {
  // Sinyal yang membatalkan fetch setelah 5 detik.
  return AbortSignal.timeout(NOTIFY_FETCH_TIMEOUT_MS)
}

/**
 * Kode galat generik untuk galat jaringan; isi galat penyedia tidak pernah diteruskan ke klien.
 *
 * Parameter : `provider` nama penyedia ('kapso', 'resend', 'telegram'); `err` galat yang tertangkap di `catch`.
 * Kembali   : `${provider}_timeout` bila galat bernama TimeoutError/AbortError, selain itu
 *             `${provider}_network_error`.
 * Langkah   : `(err as { name?: string } | null | undefined)?.name` = pengecoran tipe agar properti `name` boleh dibaca
 *             dengan aman; tanda `?.` (optional chaining) menghasilkan undefined bila `err` null/undefined, tanpa melempar.
 * Kalau diubah: bila pesan asli galat dikirim ke klien, rincian internal penyedia (URL, token di pesan) bisa bocor.
 */
export function networkErrorCode(provider: string, err: unknown): string {
  // Ambil nama galat (TimeoutError atau AbortError muncul saat melewati batas waktu).
  const name = (err as { name?: string } | null | undefined)?.name
  // Timeout menjadi {provider}_timeout; galat lain menjadi {provider}_network_error.
  return name === 'TimeoutError' || name === 'AbortError' ? `${provider}_timeout` : `${provider}_network_error`
}
