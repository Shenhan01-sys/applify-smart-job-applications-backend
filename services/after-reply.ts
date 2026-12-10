/**
 * services/after-reply.ts: antrean kecil "tugas sesudah balasan HTTP terkirim".
 *
 * PERAN FILE
 * Rute yang selesai mengerjakan aksi utama (misalnya menandai lamaran terkirim) biasanya masih harus mengirim
 * notifikasi (WhatsApp, email, Telegram, notifikasi di dalam aplikasi). Notifikasi memanggil layanan luar yang bisa
 * lambat, jadi file ini menyediakan tempat untuk menitipkan pekerjaan itu dan menjalankannya SESUDAH respons
 * sampai ke klien. Tugas yang gagal tidak boleh mengubah hasil aksi utama, sehingga galatnya ditelan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai oleh api/routes/approval.ts (rute POST /:id/mark-sent) dan api/routes/extension.ts (rute POST /report-run).
 *   Kedua rute memasang `runAfterReplyTasks` sebagai opsi `onResponse` dan memanggil `afterReplyFor(request)`
 *   untuk mendaftarkan tugas.
 * - Dipakai oleh services/extension-runner.ts sebagai nilai bawaan parameter `afterReply` (yaitu `runDetached`)
 *   bila pemanggilnya tidak punya objek request.
 * - File ini tidak mengimpor modul proyek lain, hanya tipe `FastifyRequest` dari fastify.
 *
 * ANALOGI LARAVEL
 * Mirip `dispatch(...)->afterResponse()` atau method `terminate()` pada terminable middleware: kode dijalankan
 * setelah respons dikirim ke browser, jadi pengguna tidak menunggu.
 *
 * DAFTAR ISI
 * - AfterReplyTask / AfterReply: tipe fungsi tugas dan fungsi pendaftar tugas.
 * - KEY: nama properti rahasia tempat tugas disimpan di objek request.
 * - afterReplyFor(request): mengembalikan fungsi pendaftar yang terikat ke satu request.
 * - runAfterReplyTasks(request): hook `onResponse`, menjalankan semua tugas satu per satu.
 * - runDetached: cadangan bila tidak ada request, jalan lewat `setImmediate`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa notifikasi tidak di-`await` saja sebelum `reply.send`? Karena layanan luar bisa lambat; balasan ke
 *    ekstensi atau tombol "tandai terkirim" ikut tertunda dan pengguna bisa menekan ulang (lihat komentar di bawah).
 * 2. Bagaimana kalau tugasnya melempar galat? Ditangkap `try/catch` dan diabaikan, karena aksi utamanya sudah
 *    tersimpan di database. Konsekuensinya notifikasi bisa hilang tanpa jejak (best effort).
 * 3. Kenapa tugas disimpan di properti request, bukan variabel global? Request itu satu objek per permintaan,
 *    jadi tugas milik permintaan A tidak bisa tercampur ke permintaan B. Variabel global akan tercampur.
 */
// Tipe `FastifyRequest` = tipe objek permintaan HTTP milik Fastify (setara `Illuminate\Http\Request` di Laravel).
// `import type` artinya hanya dipakai untuk pengecekan tipe dan dihapus saat kompilasi (tidak ada kode runtime).
import type { FastifyRequest } from 'fastify'  // tipe `FastifyRequest`: objek permintaan Fastify (hanya tipe, hilang saat kompilasi)

/**
 * Pekerjaan sampingan (notifikasi) yang harus jalan SESUDAH balasan HTTP terkirim.
 *
 * Pengiriman WhatsApp, email, dan Telegram memanggil layanan luar. Menunggunya sebelum membalas membuat laporan
 * ekstensi atau tombol "tandai terkirim" ikut lambat, dan pengguna bisa menekan ulang sesudah aksi yang sebenarnya
 * sudah tercatat. Rute mendaftarkan tugas lewat `afterReplyFor(request)` dan menjalankannya di hook `onResponse`.
 * Galat tugas ditelan: notifikasi hanya pelengkap.
 */

/**
 * Satu tugas sesudah-balasan: fungsi tanpa argumen yang mengembalikan Promise (hasilnya tidak dipakai, makanya `unknown`).
 */
export type AfterReplyTask = () => Promise<unknown>
/**
 * Fungsi pendaftar: menerima sebuah tugas dan hanya mencatatnya (tidak menjalankannya). Dikembalikan oleh `afterReplyFor`.
 */
export type AfterReply = (task: AfterReplyTask) => void

// Nama properti yang dipakai untuk menyimpan array tugas di dalam objek request. Alasan pemilihan namanya tidak
// tercatat di kode; kemungkinan diberi awalan garis bawah ganda dan nama Applify supaya tidak bentrok dengan
// properti bawaan Fastify (dugaan).
const KEY = '__applifyAfterReplyTasks'

/**
 * Membuat fungsi pendaftar tugas yang terikat ke satu `request`.
 *
 * Parameter: `request` = objek permintaan Fastify milik rute yang sedang berjalan.
 * Nilai kembali: fungsi `(task) => void`. Memanggilnya hanya menambahkan `task` ke daftar milik request itu.
 *
 * Langkah kerja:
 * 1. Rute memanggil `afterReplyFor(request)` dan menyimpan hasilnya (contoh: `const afterReply = afterReplyFor(request)`).
 * 2. Saat aksi utama selesai, rute memanggil `afterReply(() => kirimNotifikasi())`.
 * 3. Tugas baru dijalankan nanti oleh `runAfterReplyTasks` setelah respons terkirim.
 *
 * Efek samping: mengubah objek request (menambah properti `__applifyAfterReplyTasks`). Tidak menulis DB.
 * Kalau diubah: jika tugas langsung dijalankan di sini (bukan disimpan), notifikasi kembali menahan respons HTTP.
 * Jika `??=` diganti `=`, tugas yang didaftarkan sebelumnya tertimpa dan hilang.
 */
export function afterReplyFor(request: FastifyRequest): AfterReply {
  return (task) => {  // kembalikan fungsi pendaftar yang terikat ke satu request
    // Cast ganda lewat `unknown`: TypeScript tidak mengenal properti `__applifyAfterReplyTasks` di tipe FastifyRequest,
    // jadi request "dilihat" sebagai Record string => array tugas supaya boleh diakses dengan kunci dinamis `KEY`.
    const holder = request as unknown as Record<string, AfterReplyTask[] | undefined>
    // `??=` = isi dengan `[]` hanya bila nilainya belum ada (null/undefined), lalu `.push(task)` menambah tugas ke array itu.
    // Titik koma di awal baris (`;(`) sengaja ada: baris sebelumnya tidak diakhiri `;` dan baris ini diawali tanda `(`,
    // sehingga tanpa `;` JavaScript bisa salah menggabungkannya dengan baris atas sebagai pemanggilan fungsi.
    ;(holder[KEY] ??= []).push(task)  // tambah tugas ke larik di request; `??=` membuat larik bila belum ada
  }  // tugas hanya dicatat, belum dijalankan
}

/**
 * Hook `onResponse` Fastify: dipanggil setelah respons selesai dikirim ke klien. Dipasang pada rute lewat opsi
 * `{ onResponse: runAfterReplyTasks }` (lihat api/routes/approval.ts dan api/routes/extension.ts).
 *
 * Parameter: `request` = request yang sama dengan yang dipakai `afterReplyFor`.
 * Nilai kembali: Promise<void>; tidak pernah melempar galat.
 *
 * Langkah kerja:
 * 1. Ambil array tugas dari request. Bila kosong atau tidak ada, selesai.
 * 2. Kosongkan array lebih dulu (supaya bila hook terpanggil dua kali, tugas tidak jalan dobel).
 * 3. Jalankan tiap tugas berurutan dengan `await` (bukan paralel), masing-masing dibungkus `try/catch`.
 *
 * Kasus tepi: satu tugas gagal tidak menghentikan tugas berikutnya karena `catch` ada di dalam loop `for`.
 * Kalau diubah: bila `try/catch` dibuang, galat notifikasi bisa muncul sebagai unhandled rejection di server.
 * Bila `holder[KEY] = []` dibuang, tugas yang sama bisa terkirim dua kali bila hook dipanggil ulang.
 */
/** Hook `onResponse` rute: jalankan semua tugas yang didaftarkan, satu per satu, tanpa pernah melempar. */
export async function runAfterReplyTasks(request: FastifyRequest): Promise<void> {
  // Sama seperti di `afterReplyFor`: cast ganda agar properti dinamis bisa dibaca.
  const holder = request as unknown as Record<string, AfterReplyTask[] | undefined>
  const tasks = holder[KEY]  // daftar tugas yang terkumpul pada request ini
  if (!tasks || tasks.length === 0) return  // tak ada tugas: selesai
  holder[KEY] = []  // kosongkan daftar supaya tugas tidak jalan dua kali
  for (const task of tasks) {  // jalankan tugas satu per satu (berurutan)
    try {  // galat satu tugas tidak boleh menghentikan yang lain
      await task()  // tunggu tugas selesai
    // `catch` tanpa variabel (optional catch binding): galatnya memang tidak dipakai.
    } catch {
      // Best effort: aksi utamanya sudah selesai dan tercatat.
    }
  }  // lanjut ke tugas berikutnya
}

/**
 * Cadangan untuk kode yang tidak punya objek request (contoh: parameter bawaan `afterReply` di extension-runner.ts).
 * Bertipe `AfterReply`, jadi bisa ditukar dengan hasil `afterReplyFor(request)`.
 *
 * Langkah kerja:
 * 1. `setImmediate` menunda eksekusi sampai giliran event loop berikutnya, jadi pemanggil tidak menunggu.
 * 2. `Promise.resolve().then(task)` membungkus tugas sehingga galat sinkron (throw biasa) pun menjadi rejection.
 * 3. `.catch(() => undefined)` menelan semua galat tersebut.
 *
 * Kalau diubah: bila `setImmediate` diganti pemanggilan langsung `task()`, tugas berjalan di alur pemanggil
 * dan galat sinkronnya bisa merusak pemanggil. Tidak ada jaminan tugas selesai bila proses dimatikan.
 */
/** Cadangan untuk pemanggil tanpa konteks permintaan: jalankan terlepas dari alur pemanggil, galat ditelan. */
export const runDetached: AfterReply = (task) => {
  setImmediate(() => {  // jadwalkan di giliran event loop berikutnya (sesudah kode saat ini selesai)
    Promise.resolve()  // mulai rantai Promise kosong
      .then(task)  // jalankan tugas
      .catch(() => undefined)  // galat diabaikan (upaya terbaik)
  })
}
