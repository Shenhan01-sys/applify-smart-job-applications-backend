// Tes unit: penutupan server yang rapi (services/graceful-shutdown.ts) saat menerima SIGTERM/SIGINT, misalnya ketika PM2 atau Docker menghentikan backend.
// Jenis: unit + satu tes memakai Fastify sungguhan di port acak. Proses dan pewaktu diganti objek palsu agar tes tidak benar-benar keluar. Jalan: `npx tsx --test tests/graceful-shutdown.test.ts`.
// Konsep: SIGTERM = sinyal OS "tolong berhenti"; graceful = menunggu request yang sedang jalan selesai dulu. Tanpa itu, pengguna yang sedang menyimpan data bisa terputus.
// Konsep: fake = objek tiruan (pengganti `process.on` dan `process.exit`) agar tes tidak mematikan runner (padanan mock `Process` di Laravel).
import test from 'node:test'  // test (node:test)
import assert from 'node:assert/strict'  // assert strict (===)
import { createRequire } from 'node:module'  // createRequire: membaca file CommonJS (.cjs) dari modul ESM
import Fastify from 'fastify'  // Fastify sungguhan untuk tes terakhir
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  installGracefulShutdown,
  shutdownTimeoutFromEnv,
  type ShutdownApp,
  type ShutdownProcess,
} from '../services/graceful-shutdown.js'  // installGracefulShutdown: memasang handler sinyal; shutdownTimeoutFromEnv: membaca batas waktu dari env; tipe ShutdownApp/ShutdownProcess = bentuk objek yang dibutuhkan

/** BS-08 (audit 48.3): SIGTERM/SIGINT menutup server dengan rapi. Tanpa sinyal sungguhan, tanpa proses.exit sungguhan. */

// Helper: proses palsu yang mencatat handler sinyal terpasang dan kode exit yang diminta, tanpa mematikan proses nyata.
function fakeProc() {
  const handlers = new Map<string, () => void>()  // peta sinyal -> fungsi pemanggil
  const exits: number[] = []  // daftar kode exit yang diminta
  const proc: ShutdownProcess = {  // objek yang meniru bagian process yang dipakai
    on: (signal, handler) => void handlers.set(signal, handler),  // on: simpan handler per sinyal
    exit: (code) => void exits.push(code),  // exit: catat kode, jangan keluar sungguhan
  }
  return { proc, handlers, exits }
}
// Logger palsu yang diam (tidak mencetak apa-apa).
const silentLog = { info: () => undefined, error: () => undefined }

// Perilaku: SIGTERM dan SIGINT terpasang; shutdown menutup app sekali lalu keluar kode 0 walau sinyal datang berulang.
// Dicegah: sinyal ganda menutup server dua kali sehingga error, atau handler tidak terpasang sama sekali.
test('sinyal SIGTERM dan SIGINT terpasang; menutup app lalu keluar kode 0; sinyal berulang tidak menutup dua kali', async () => {
  let closes = 0  // penghitung pemanggilan close
  const app: ShutdownApp = { close: async () => void closes++, log: silentLog }  // app palsu: close menambah penghitung
  const { proc, handlers, exits } = fakeProc()  // proses palsu
  const shutdown = installGracefulShutdown(app, { proc, timeoutMs: 5000, setTimer: () => ({ unref() {} }) })  // pasang shutdown; pewaktu palsu agar tidak ada timer nyata
  assert.deepEqual([...handlers.keys()].sort(), ['SIGINT', 'SIGTERM'])  // harapan: tepat dua sinyal terpasang (SIGINT dan SIGTERM)

  handlers.get('SIGTERM')!()  // kirim SIGTERM
  handlers.get('SIGINT')!()  // kirim SIGINT (diabaikan karena sudah menutup)
  await shutdown('SIGTERM')  // tunggu proses shutdown selesai
  assert.equal(closes, 1)  // harapan: close hanya dipanggil sekali
  assert.deepEqual(exits, [0])  // harapan: keluar dengan kode 0 (sukses)
})

// Perilaku: bila app.close gagal, proses keluar dengan kode 1 dan error dicatat di log.
// Dicegah: kegagalan menutup server diam-diam dianggap sukses.
test('app.close gagal: keluar kode 1', async () => {
  const errors: string[] = []  // wadah pesan error log
  const app: ShutdownApp = {  // app palsu yang gagal menutup
    close: async () => {
      throw new Error('boom')  // close melempar error
    },
    log: { info: () => undefined, error: (m) => void errors.push(m) },  // logger menyimpan pesan error
  }
  const { proc, exits } = fakeProc()
  await installGracefulShutdown(app, { proc, timeoutMs: 5000, setTimer: () => ({ unref() {} }) })('SIGTERM')  // jalankan shutdown SIGTERM
  assert.deepEqual(exits, [1])  // harapan: keluar kode 1
  assert.match(errors.join('\n'), /gagal menutup server: boom/)  // harapan: pesan log menyebut "gagal menutup server: boom"
})

// Perilaku: bila penutupan melewati batas waktu, proses dipaksa keluar kode 1 dan pewaktunya di-unref (tidak menahan proses hidup).
// Dicegah: server hang saat shutdown sehingga PM2 harus membunuhnya dengan keras.
test('penutupan melewati batas waktu: proses dipaksa keluar kode 1, pewaktu di-unref', async () => {
  const app: ShutdownApp = { close: () => new Promise(() => undefined), log: silentLog }  // app palsu yang close-nya tidak pernah selesai
  const { proc, exits } = fakeProc()
  let fire: (() => void) | undefined  // fungsi yang dipasang pewaktu
  let unrefd = false  // penanda unref dipanggil
  let delay = 0  // lama batas waktu yang diminta
  // Pewaktu palsu: menyimpan fungsi dan lamanya tanpa menunggu waktu sungguhan.
  const shutdown = installGracefulShutdown(app, {
    proc,
    timeoutMs: 1234,
    setTimer: (fn, ms) => {  // setTimer palsu
      fire = fn  // simpan fungsi pewaktu
      delay = ms  // simpan lama
      return { unref: () => void (unrefd = true) }  // unref ditandai
    },
  })
  void shutdown('SIGTERM')  // mulai shutdown tanpa menunggu (karena close menggantung)
  assert.equal(delay, 1234)  // harapan: pewaktu diminta 1234 ms
  assert.equal(unrefd, true)  // harapan: pewaktu di-unref
  assert.deepEqual(exits, [])  // harapan: belum keluar
  fire!()  // simulasikan pewaktu berbunyi (waktu habis)
  assert.deepEqual(exits, [1])  // harapan: proses keluar paksa dengan kode 1
})

// Perilaku: SHUTDOWN_TIMEOUT_MS yang sah dipakai; kosong, nol, negatif, di bawah 1000, di atas 120000, bukan angka, atau pecahan memakai nilai bawaan.
// Dicegah: salah ketik env membuat timeout 0 (langsung mati) atau terlalu lama.
test('batas waktu dari lingkungan: nilai sah dipakai, nilai tidak sah memakai bawaan', () => {
  assert.equal(shutdownTimeoutFromEnv({}), DEFAULT_SHUTDOWN_TIMEOUT_MS)  // tanpa env -> bawaan
  assert.equal(shutdownTimeoutFromEnv({ SHUTDOWN_TIMEOUT_MS: '8000' }), 8000)  // 8000 sah
  for (const bad of ['', '0', '-5', '999', '120001', 'abc', '1.5']) {  // daftar nilai tidak sah
    assert.equal(shutdownTimeoutFromEnv({ SHUTDOWN_TIMEOUT_MS: bad }), DEFAULT_SHUTDOWN_TIMEOUT_MS, bad)  // harapan: tiap nilai buruk jatuh ke bawaan (argumen terakhir = pesan bila gagal)
  }
})

// Perilaku: pada Fastify sungguhan, request yang sedang berjalan diselesaikan dulu sebelum port ditutup.
// Dicegah: pengguna yang sedang mengirim data terputus ketika backend di-restart.
test('Fastify sungguhan: permintaan yang sedang jalan selesai dulu, sesudahnya port tertutup', async () => {
  const app = Fastify()  // server Fastify sungguhan
  let release!: () => void  // fungsi pelepas gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang: request /slow menunggu sampai dilepas
  let started!: () => void  // fungsi penanda request dimulai
  const startedP = new Promise<void>((r) => (started = r))  // promise yang selesai saat request dimulai
  app.get('/slow', async () => {  // route lambat: menandai mulai, menunggu gerbang, lalu menjawab ok
    started()
    await gate
    return { ok: true }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })  // listen di port acak (port 0) pada alamat loopback
  const port = (app.server.address() as { port: number }).port  // ambil nomor port yang dipakai

  const { proc, exits } = fakeProc()  // proses palsu
  const shutdown = installGracefulShutdown(app as unknown as ShutdownApp, { proc, timeoutMs: 5000, setTimer: () => ({ unref() {} }) })  // pasang shutdown pada Fastify sungguhan

  const inFlight = fetch(`http://127.0.0.1:${port}/slow`, { headers: { connection: 'close' } }).then((r) => r.json())  // kirim request lambat dengan fetch sungguhan (koneksi ditutup setelah jawaban)
  await startedP  // tunggu sampai request benar-benar dimulai di server
  const closing = shutdown('SIGTERM')  // mulai shutdown saat request masih jalan
  await new Promise((r) => setTimeout(r, 30))  // beri jeda 30 ms agar shutdown sempat berjalan
  assert.deepEqual(exits, [], 'belum keluar selama permintaan masih jalan')  // harapan: belum keluar selama request masih jalan

  release()  // lepas gerbang: request boleh selesai
  assert.deepEqual(await inFlight, { ok: true })  // harapan: request yang sedang jalan tetap dijawab {ok:true}
  await closing  // tunggu shutdown selesai
  assert.deepEqual(exits, [0])  // harapan: keluar kode 0
  await assert.rejects(fetch(`http://127.0.0.1:${port}/slow`), 'port sudah tertutup')  // harapan: port tertutup, fetch baru gagal
})

// Perilaku: kill_timeout PM2 harus lebih besar daripada batas penutupan rapi bawaan.
// Dicegah: PM2 membunuh proses sebelum sempat menutup dengan rapi.
test('PM2 kill_timeout lebih besar daripada batas penutupan rapi bawaan', () => {
  const require = createRequire(import.meta.url)  // require untuk membaca file .cjs
  const eco = require('../ecosystem.config.cjs') as { apps: Array<{ kill_timeout: number }> }  // baca konfigurasi PM2
  assert.ok(eco.apps[0].kill_timeout > DEFAULT_SHUTDOWN_TIMEOUT_MS, `kill_timeout=${eco.apps[0].kill_timeout}`)  // harapan: kill_timeout > batas bawaan
})
