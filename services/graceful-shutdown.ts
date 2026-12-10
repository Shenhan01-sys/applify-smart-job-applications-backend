/**
 * services/graceful-shutdown.ts: menutup server dengan rapi saat proses diminta berhenti, dan menjaga proses dari galat yang tidak tertangani.
 *
 * PERAN FILE
 * Saat server di-redeploy (Railway), `pm2 reload`, atau `docker stop`, sistem operasi mengirim sinyal SIGTERM. Tanpa penangan, Node langsung mati dan permintaan yang sedang berjalan (mis. panggilan AI puluhan detik) terputus.
 * File ini memasang penangan sinyal yang: menutup port baru, menunggu permintaan yang sedang jalan selesai, lalu keluar dengan kode 0; bila lebih dari batas waktu, paksa keluar kode 1.
 * Fungsi kedua (`installProcessGuards`) menangkap `unhandledRejection`/`uncaughtException`, mencatat satu baris ringkas, lalu keluar kode 1 agar orchestrator me-restart proses dengan bersih.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipasang sekali di api/index.ts: `installGracefulShutdown(app)` dan `installProcessGuards(app.log)` setelah server dibuat. Tidak ada rute yang memanggilnya langsung; berlaku untuk seluruh server.
 * - Tidak mengimpor modul proyek lain. Batas waktu harus lebih kecil daripada `kill_timeout` PM2 (ecosystem.config.cjs) dan jeda henti Railway, kalau tidak proses dimatikan paksa lebih dulu.
 *
 * ANALOGI LARAVEL
 * Mirip `php artisan queue:restart` / signal handling pada worker Laravel (`pcntl_signal`): menyelesaikan job yang berjalan sebelum proses berhenti.
 *
 * DAFTAR ISI
 * - DEFAULT_SHUTDOWN_TIMEOUT_MS: batas waktu bawaan 25 detik.
 * - ShutdownApp, ShutdownProcess, GracefulShutdownOptions: antarmuka (dibuat sempit agar mudah dites).
 * - shutdownTimeoutFromEnv(env): membaca `SHUTDOWN_TIMEOUT_MS`.
 * - installGracefulShutdown(app, opts): memasang penangan SIGTERM/SIGINT.
 * - installProcessGuards(log, proc): penjaga galat proses.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Apa yang terjadi bila ada permintaan yang menggantung saat shutdown? `setTimer` memaksa `proc.exit(1)` setelah `timeoutMs`; pewaktu di-`unref` agar tidak menahan proses bila server sudah tertutup lebih cepat.
 * 2. Kenapa sinyal kedua diabaikan? Variabel `running` menyimpan janji penutupan; panggilan berikutnya mengembalikan janji yang sama sehingga `app.close()` tidak dipanggil dua kali.
 * 3. Kenapa proses keluar bila ada `uncaughtException`? Status proses tidak lagi dapat dipercaya; lebih aman mati lalu di-restart orchestrator.
 */
/**
 * Penutupan server yang rapi (audit 48.3 BS-08).
 *
 * Tanpa penangan SIGTERM/SIGINT, Node langsung berhenti saat redeploy (Railway), `pm2 reload`, atau `docker stop`,
 * dan permintaan yang sedang jalan terputus. Rantai AI bisa memakan puluhan detik (surat, CV, penilaian), jadi
 * pengguna menerima galat jaringan padahal model sudah dipanggil dan jatah laju sudah tercatat.
 *
 * Alur: sinyal pertama menutup port (app.close() menunggu permintaan yang sedang jalan dan menutup koneksi
 * keep-alive yang menganggur), lalu proses keluar dengan kode 0. Bila penutupan melewati `timeoutMs`, proses
 * dipaksa keluar dengan kode 1. Sinyal berikutnya selama penutupan diabaikan.
 *
 * Batas waktu harus lebih kecil daripada `kill_timeout` PM2 (ecosystem.config.cjs) dan jeda henti penampung
 * (Railway), kalau tidak proses dimatikan paksa lebih dulu.
 */

// Batas waktu penutupan bawaan: 25 detik (`25_000` ms; garis bawah hanya pemisah ribuan).
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 25_000

// ShutdownApp: bagian aplikasi yang dibutuhkan: `close()` (menutup server Fastify, mengembalikan Promise) dan `log` (info/error). Sengaja antarmuka sempit agar tes memakai objek palsu.
export interface ShutdownApp {
  close(): Promise<unknown>  // menutup server Fastify (mengembalikan Promise)
  log: { info(message: string): void; error(message: string): void }  // logger dengan level info dan error
}

// ShutdownProcess: bagian objek `process` yang dibutuhkan: `on(sinyal, handler)` dan `exit(kode)`.
export interface ShutdownProcess {
  on(signal: NodeJS.Signals, handler: () => void): unknown  // daftarkan penangan sinyal
  exit(code: number): unknown  // keluar dari proses dengan kode status
}

// GracefulShutdownOptions: opsi: `signals` (sinyal yang didengar), `timeoutMs`, `proc` (pengganti `process`), `setTimer` (pengganti `setTimeout`; hanya tes yang mengganti).
export interface GracefulShutdownOptions {
  signals?: NodeJS.Signals[]  // sinyal yang didengar (bawaan SIGTERM dan SIGINT)
  timeoutMs?: number  // batas waktu penutupan dalam ms
  proc?: ShutdownProcess  // pengganti objek `process` (untuk tes)
  /** Hanya tes yang mengganti ini. Pewaktu harus unref supaya tidak menahan proses. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown }
}

// shutdownTimeoutFromEnv: membaca env `SHUTDOWN_TIMEOUT_MS`. Nilai sah = bilangan bulat 1000 sampai 120000 ms; selain itu (kosong, bukan angka, di luar rentang) memakai bawaan 25 detik. `120_000` = 120000.
/** Batas waktu dari lingkungan (`SHUTDOWN_TIMEOUT_MS`, 1000..120000 ms); nilai tidak sah memakai bawaan. */
export function shutdownTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.SHUTDOWN_TIMEOUT_MS)  // baca env sebagai angka
  return Number.isInteger(n) && n >= 1000 && n <= 120_000 ? n : DEFAULT_SHUTDOWN_TIMEOUT_MS  // bilangan bulat 1000 sampai 120000 sah; selain itu pakai bawaan
}

// installGracefulShutdown: memasang penangan sinyal penutupan.
//
// Parameter: `app` (ShutdownApp), `opts` (opsional). Nilai kembali: fungsi `shutdown(signal)` yang sama dengan yang dipanggil sinyal (berguna untuk tes); pemanggilan kedua mengembalikan Promise yang sama.
//
// Langkah kerja `shutdown(signal)`:
// 1. Bila sudah berjalan (`running` terisi), kembalikan Promise yang sama (sinyal berulang diabaikan).
// 2. Catat log "diterima" lalu pasang pewaktu paksa-keluar: setelah `timeoutMs`, log galat dan `proc.exit(1)`. `timer.unref?.()` agar pewaktu tidak menahan proses hidup.
// 3. `app.close()` menutup port dan menunggu permintaan yang sedang jalan; berhasil: log "tertutup" lalu `exit(0)`; gagal: log pesan galat lalu `exit(1)`.
// Pemasangan: untuk tiap sinyal (bawaan SIGTERM dan SIGINT) `proc.on(sinyal, ...)` memanggil `shutdown`. `void shutdown(signal)` = sengaja mengabaikan Promise (tanpa menunggu).
// Efek samping: mendaftarkan listener sinyal pada proses dan, saat sinyal tiba, menutup server lalu mematikan proses.
// Kalau diubah: bila pewaktu dihapus, permintaan menggantung membuat proses tidak pernah mati sampai dibunuh paksa; bila `exit(0)` dihapus, proses bisa tetap hidup karena handle lain.
/**
 * Pasang penangan sinyal. Mengembalikan fungsi penutupan yang sama dengan yang dipanggil sinyal (dipakai tes);
 * pemanggilan kedua mengembalikan janji yang sama.
 */
export function installGracefulShutdown(app: ShutdownApp, opts: GracefulShutdownOptions = {}): (signal: string) => Promise<void> {
  // `process as unknown as ShutdownProcess`: cast ganda karena tipe `process` Node lebih lebar dari antarmuka sempit di atas. `??` memakai `opts.proc` bila ada (tes), selain itu `process` asli.
  const proc = opts.proc ?? (process as unknown as ShutdownProcess)
  const timeoutMs = opts.timeoutMs ?? shutdownTimeoutFromEnv()  // batas waktu: dari opsi atau env
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))  // pewaktu: dari opsi atau `setTimeout`
  let running: Promise<void> | null = null  // janji penutupan yang sedang berjalan (null bila belum mulai)

  const shutdown = (signal: string): Promise<void> => {  // fungsi penutupan, dipanggil pada tiap sinyal
    if (running) return running  // sudah berjalan: kembalikan janji yang sama (sinyal ganda tidak menutup dua kali)
    app.log.info(`[shutdown] ${signal} diterima, menutup server (maks ${timeoutMs} ms)`)  // catat sinyal yang diterima
    const timer = setTimer(() => {  // pewaktu pengaman: bila penutupan macet, paksa keluar
      app.log.error(`[shutdown] penutupan melewati ${timeoutMs} ms, proses dipaksa keluar`)  // catat bahwa batas waktu terlewati
      proc.exit(1)  // keluar dengan kode 1 (gagal)
    }, timeoutMs)  // batas waktu pewaktu
    timer.unref?.()  // `unref`: pewaktu tidak menahan proses bila pekerjaan lain selesai
    running = app  // mulai penutupan
      .close()
      // Rantai Promise: `.then` untuk sukses, `.catch` untuk gagal. `err instanceof Error ? err.message : String(err)` mengambil pesan bila berupa Error, atau mengubahnya jadi teks.
      .then(() => {
        app.log.info('[shutdown] server tertutup')  // server tertutup rapi
        proc.exit(0)  // keluar dengan kode 0 (sukses)
      })
      .catch((err: unknown) => {  // penutupan gagal
        app.log.error(`[shutdown] gagal menutup server: ${err instanceof Error ? err.message : String(err)}`)  // catat penyebab galat
        proc.exit(1)  // keluar dengan kode 1
      })
    return running  // kembalikan janji penutupan
  }

  for (const signal of opts.signals ?? ['SIGTERM', 'SIGINT']) {  // pasang penangan untuk tiap sinyal
    proc.on(signal, () => {  // saat sinyal datang
      void shutdown(signal)  // `void`: janji sengaja tidak ditunggu
    })
  }
  return shutdown  // kembalikan fungsi penutupan (dipakai tes)
}

// installProcessGuards: memasang penjaga untuk galat proses yang tidak tertangani (kode H-08 pada audit).
//
// Parameter: `log` (hanya `error`), `proc` (bawaan `process`; antarmuka `on` dan `exit`). Nilai kembali: tidak ada.
// Langkah: dua penangan didaftarkan untuk 'unhandledRejection' (Promise ditolak tanpa catch) dan 'uncaughtException' (throw tanpa try/catch). Masing-masing mencatat satu baris `[backend] FATAL <sumber>: <alasan>` (maks 400 karakter, tanpa objek error mentah),
// lalu memanggil `proc.exit(1)` SEKALI (bendera `exiting`) supaya orchestrator (Railway/PM2) me-restart proses secara bersih.
// `formatReason`: Error -> "Nama: pesan"; selain itu `String(reason)`; bila itu pun gagal (objek aneh) -> 'unknown_fatal_error'. Efek samping: listener global pada proses; mematikan proses saat galat fatal.
/**
 * Penjaga error proses tak tertangani untuk backend (audit 48.5 H-08).
 * Mencatat pesan ringkas (maks 400 karakter, tanpa objek error mentah) agar mudah dicari di log Railway,
 * lalu keluar dengan kode 1 supaya orchestrator me-restart proses secara bersih.
 */
export function installProcessGuards(
  log: { error(message: string): void },  // logger galat
  proc: { on(event: string, listener: (err: unknown) => void): unknown; exit(code: number): unknown } = process as any  // pengganti `process` (untuk tes)
): void {  // tidak mengembalikan nilai
  const formatReason = (reason: unknown): string => {  // ubah alasan galat menjadi teks pendek
    if (reason instanceof Error) return `${reason.name}: ${reason.message}`.slice(0, 400)  // objek Error: "Nama: pesan", paling panjang 400 karakter
    try {  // nilai lain: coba ubah ke teks
      return String(reason).slice(0, 400)  // paling panjang 400 karakter
    } catch {  // gagal diubah ke teks
      return 'unknown_fatal_error'  // nama galat tetap
    }
  }
  let exiting = false  // penanda sudah keluar (mencegah keluar ganda)
  // Fungsi tingkat tinggi (curried): `handle('sumber')` mengembalikan fungsi `(err) => ...` yang dipasang ke event; sumber dikunci lewat closure.
  const handle = (source: string) => (err: unknown) => {
    log.error(`[backend] FATAL ${source}: ${formatReason(err)}`)  // catat galat fatal beserta sumbernya
    if (!exiting) {  // baru pertama kali
      exiting = true  // tandai sudah keluar
      proc.exit(1)  // keluar dengan kode 1
    }
  }
  proc.on('unhandledRejection', handle('unhandledRejection'))  // pasang penangan janji ditolak tanpa penanganan
  proc.on('uncaughtException', handle('uncaughtException'))  // pasang penangan pengecualian yang tidak tertangkap
}
