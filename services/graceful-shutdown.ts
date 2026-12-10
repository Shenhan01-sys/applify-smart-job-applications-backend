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
  close(): Promise<unknown>
  log: { info(message: string): void; error(message: string): void }
}

// ShutdownProcess: bagian objek `process` yang dibutuhkan: `on(sinyal, handler)` dan `exit(kode)`.
export interface ShutdownProcess {
  on(signal: NodeJS.Signals, handler: () => void): unknown
  exit(code: number): unknown
}

// GracefulShutdownOptions: opsi: `signals` (sinyal yang didengar), `timeoutMs`, `proc` (pengganti `process`), `setTimer` (pengganti `setTimeout`; hanya tes yang mengganti).
export interface GracefulShutdownOptions {
  signals?: NodeJS.Signals[]
  timeoutMs?: number
  proc?: ShutdownProcess
  /** Hanya tes yang mengganti ini. Pewaktu harus unref supaya tidak menahan proses. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => unknown }
}

// shutdownTimeoutFromEnv: membaca env `SHUTDOWN_TIMEOUT_MS`. Nilai sah = bilangan bulat 1000 sampai 120000 ms; selain itu (kosong, bukan angka, di luar rentang) memakai bawaan 25 detik. `120_000` = 120000.
/** Batas waktu dari lingkungan (`SHUTDOWN_TIMEOUT_MS`, 1000..120000 ms); nilai tidak sah memakai bawaan. */
export function shutdownTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.SHUTDOWN_TIMEOUT_MS)
  return Number.isInteger(n) && n >= 1000 && n <= 120_000 ? n : DEFAULT_SHUTDOWN_TIMEOUT_MS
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
  const timeoutMs = opts.timeoutMs ?? shutdownTimeoutFromEnv()
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  let running: Promise<void> | null = null

  const shutdown = (signal: string): Promise<void> => {
    if (running) return running
    app.log.info(`[shutdown] ${signal} diterima, menutup server (maks ${timeoutMs} ms)`)
    const timer = setTimer(() => {
      app.log.error(`[shutdown] penutupan melewati ${timeoutMs} ms, proses dipaksa keluar`)
      proc.exit(1)
    }, timeoutMs)
    timer.unref?.()
    running = app
      .close()
      // Rantai Promise: `.then` untuk sukses, `.catch` untuk gagal. `err instanceof Error ? err.message : String(err)` mengambil pesan bila berupa Error, atau mengubahnya jadi teks.
      .then(() => {
        app.log.info('[shutdown] server tertutup')
        proc.exit(0)
      })
      .catch((err: unknown) => {
        app.log.error(`[shutdown] gagal menutup server: ${err instanceof Error ? err.message : String(err)}`)
        proc.exit(1)
      })
    return running
  }

  for (const signal of opts.signals ?? ['SIGTERM', 'SIGINT']) {
    proc.on(signal, () => {
      void shutdown(signal)
    })
  }
  return shutdown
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
  log: { error(message: string): void },
  proc: { on(event: string, listener: (err: unknown) => void): unknown; exit(code: number): unknown } = process as any
): void {
  const formatReason = (reason: unknown): string => {
    if (reason instanceof Error) return `${reason.name}: ${reason.message}`.slice(0, 400)
    try {
      return String(reason).slice(0, 400)
    } catch {
      return 'unknown_fatal_error'
    }
  }
  let exiting = false
  // Fungsi tingkat tinggi (curried): `handle('sumber')` mengembalikan fungsi `(err) => ...` yang dipasang ke event; sumber dikunci lewat closure.
  const handle = (source: string) => (err: unknown) => {
    log.error(`[backend] FATAL ${source}: ${formatReason(err)}`)
    if (!exiting) {
      exiting = true
      proc.exit(1)
    }
  }
  proc.on('unhandledRejection', handle('unhandledRejection'))
  proc.on('uncaughtException', handle('uncaughtException'))
}
