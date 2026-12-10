/*
 * =====================================================================================================
 * services/worker-wake.ts  |  MEMBANGUNKAN HOST WORKER TAMBAHAN (InstaBox dan Simular)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Worker Applify (pengisi formulir Playwright) berjalan di Railway terus-menerus, tetapi ada dua host tambahan (InstaBox dan Simular box) yang hanya hidup bila ada pekerjaan.
 *   Begitu tugas untuk worker masuk antrean, file ini "membangunkan" host itu (resume mesin lalu menjalankan perintah mulai-worker). Ini bantuan saja: worker Railway tetap bisa
 *   mengerjakan tugas yang sama, dan dua worker tidak mengirim ganda karena klaim memakai SKIP LOCKED serta satu persetujuan hanya bisa mengirim sekali (approval_submit_claims).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/queue.service.ts (method wakeWorkers, sesudah INSERT ke automation_queue berhasil). Karena itu terpicu lewat rute yang memasukkan tugas worker:
 *   POST /api/queue/scan, POST /api/queue/apply, POST /api/automation/queue, dan POST /api/approvals/:id/approve atau /rerun (kanal worker). Dipanggil tanpa menunggu, tidak pernah melempar,
 *   dan tidak memperlambat balasan. File ini memanggil services/notifications-switch.ts (isTestRuntime). Tes: tests/worker-wake.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip listener event yang dijalankan sesudah `Queue::push()` untuk menyalakan autoscaler / `queue:work` di server lain (Horizon yang menambah worker), tetapi dengan HTTP API InstaBox dan CLI Simular.
 *
 * DAFTAR ISI
 *   WakeHost, WakeStatus, WakeResult, WakeLogger, WakeState, WakeTimeouts, CliRunResult, CliRunner, WakeDeps   tipe
 *   WAKE_DEBOUNCE_MS, DEFAULT_WAKE_TIMEOUTS, INSTABOX_BASE_URL, SIMULAR_DEFAULT_BOX_NAME   konstanta
 *   readInstaboxConfig(), readSimularConfig()   membaca konfigurasi dari env
 *   readApiError(), cooldownResult(), warnOnce()   pembantu galat dan log
 *   wakeInstabox()                   resume lewat REST, tunggu operasi, lalu exec
 *   buildSimularEnv(), resolveSimularLauncher(), defaultSimularRunner(), safeSnippet()   pembantu CLI Simular
 *   wakeSimular()                    wake lalu exec lewat CLI
 *   wakeWorkerHosts(), triggerWorkerWake()   fungsi utama dan pemicu "tembak dan lupakan"
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Apa yang terjadi bila InstaBox atau Simular gagal dibangunkan?
 *   J: Tidak ada dampak ke pengguna: hasilnya dicatat 'failed' dan tugas tetap dikerjakan worker Railway. Semua galat ditelan; triggerWorkerWake tidak mengembalikan promise.
 *   T: Mengapa ada debounce 60 detik?
 *   J: Supaya banyak tugas yang masuk beruntun tidak memicu banyak permintaan resume; paling banyak satu percobaan per host per WAKE_DEBOUNCE_MS. Jawaban 409 machine_cooldown memperpanjang jeda.
 *   T: Bagaimana rahasia (kunci API) dijaga?
 *   J: Kunci tidak pernah di log atau argumen perintah: InstaBox lewat header X-API-Key, Simular lewat env BOX_TOKEN pada anak proses yang hanya berisi salinan minimal env (SIMULAR_ENV_PASSTHROUGH). Pesan galat disamarkan (safeSnippet).
 *   T: Apakah tes bisa membangunkan mesin sungguhan?
 *   J: Tidak: isTestRuntime() membuat wakeWorkerHosts tidak melakukan apa-apa saat dijalankan sebagai tes dengan process.env sungguhan.
 */
/**
 * Pembangun host worker tambahan (REQ-054): InstaBox dan Simular box hanya hidup bila ada pekerjaan. Setelah sebuah
 * tugas untuk worker masuk antrean, backend membangunkan host itu dan menjalankan worker dalam mode singgah
 * (`WORKER_IDLE_EXIT_MS`, worker keluar sendiri bila antrean sepi). Worker Railway tetap jalan dan tetap bisa
 * mengerjakan tugas yang sama: klaim memakai SKIP LOCKED, dan satu persetujuan hanya bisa mengirim sekali
 * (`approval_submit_claims`), jadi dua worker tidak pernah mengirim ganda.
 *
 * Aturan:
 *   - Konfigurasi hanya dari env. Env tidak lengkap = tidak melakukan apa-apa. Kunci dan id mesin tidak pernah dicatat di log.
 *   - Dipanggil tanpa menunggu (`triggerWorkerWake`), tidak pernah melempar, dan tidak pernah memperlambat atau
 *     menggagalkan balasan persetujuan. Setiap permintaan keluar punya batas waktu.
 *   - Paling banyak satu percobaan per host per `WAKE_DEBOUNCE_MS`. Jawaban 409 `machine_cooldown` memperpanjang
 *     jedanya sepanjang `retryAfterSeconds`; tugasnya tetap dikerjakan worker Railway.
 *   - Saat dijalankan sebagai uji dengan `process.env` sungguhan, tidak ada panggilan keluar (isTestRuntime), supaya
 *     `.env` lokal yang berisi kunci tidak membangunkan mesin sungguhan. Uji yang menyuntikkan `env` sendiri tidak terkena.
 *
 * InstaBox (https://instabox.sh/docs/llms.txt, dibaca 2026-12-03): `POST /v1/machines/{id}/resume` dengan
 * `Idempotency-Key` menjawab 202 + operasi (bisa belum selesai), `GET /v1/operations/{id}?wait=Ns` menunggu operasi,
 * `POST /v1/machines/{id}/exec` (`cmd` lewat `bash -lc`, tanpa Idempotency-Key) menjalankan perintah. Kunci lewat
 * header `X-API-Key`. Cooldown sesudah batas lari maksimum menjawab `409 machine_cooldown` + `retryAfterSeconds`.
 *
 * Simular box (CLI resmi `@simular-ai/box` 1.4.0, bin `simular-box`, dicoba langsung 2026-12-03): dibangunkan lewat CLI,
 * bukan REST. CLI dijalankan dengan `child_process.execFile` (tanpa shell) lewat `process.execPath` + `bin/simular-box.js`
 * milik paket itu (pembungkus kecil yang menjalankan binary native dari paket opsional per platform). Kunci pribadi
 * (`cb_...`) hanya masuk lewat env `BOX_TOKEN` milik anak proses: tidak pernah di argv, tidak pernah di log, dan env anak
 * proses hanya salinan minimal dari env backend. Dua langkah:
 *   1. `wake --box <nama>`: membangunkan atau menyalakan box dan menunggu sampai jalan. Kode keluar 6 = antre menunggu
 *      tempat; dicatat "queued" lalu berhenti (tugas tetap dikerjakan worker Railway).
 *   2. `exec --box <nama> --sh <SIMULAR_WORKER_CMD>`: menjalankan perintah mulai-worker di box lewat `bash -lc`. Keluar
 *      dengan kode perintah itu, atau 255 bila CLI gagal menjalankannya.
 */
// execFile = menjalankan program luar TANPA shell (lebih aman dari exec karena argumen tidak diparse shell); dipakai untuk CLI simular-box.
import { execFile } from 'node:child_process'
// randomUUID = pembuat UUID acak bawaan Node.js; dipakai sebagai Idempotency-Key permintaan resume InstaBox.
import { randomUUID } from 'node:crypto'
// createRequire = membuat fungsi `require` di dalam ES module (yang tidak punya require bawaan); dipakai untuk mencari path paket @simular-ai/box.
import { createRequire } from 'node:module'
// isTestRuntime() = true saat berjalan sebagai tes dengan process.env sungguhan (notifications-switch.ts); membuat file ini tidak memanggil jaringan saat tes.
import { isTestRuntime } from './notifications-switch.js'

// Dua host yang didukung. WakeStatus = hasil satu percobaan: started (berhasil dijalankan), debounced (ditahan jeda), cooldown (mesin sedang istirahat atau antre), failed (gagal).
export type WakeHost = 'instabox' | 'simular'

export type WakeStatus = 'started' | 'debounced' | 'cooldown' | 'failed'

// Hasil satu host: host, status, detail (kode singkat; tidak pernah memuat kunci), retryAfterSeconds (bila ada).
export interface WakeResult {
  host: WakeHost  // host yang dicoba (instabox atau simular)
  status: WakeStatus  // hasil: started, debounced, cooldown, atau failed
  /** Kode galat atau keterangan singkat; tidak pernah berisi kunci. */
  detail?: string
  retryAfterSeconds?: number  // detik yang disarankan sebelum mencoba lagi (bila ada)
}

// Antarmuka pencatat log minimal (info dan warn) supaya tes bisa menangkap log tanpa console sungguhan.
export interface WakeLogger {
  info(message: string): void  // catatan biasa
  warn(message: string): void  // catatan peringatan
}

// Keadaan yang bertahan antar-tugas dalam satu proses backend: kapan boleh mencoba lagi per host (Map), dan peringatan konfigurasi yang sudah dicatat (Set) agar tidak berulang.
export interface WakeState {
  /** Waktu paling awal (ms epoch) percobaan berikutnya per host. */
  nextAllowedAt: Map<WakeHost, number>
  /** Peringatan konfigurasi yang sudah dicatat, supaya tidak berulang di setiap tugas. */
  warned: Set<string>
}

// Membuat keadaan kosong. Satu instance dipakai bersama (processState); tes membuat sendiri untuk isolasi.
export function createWakeState(): WakeState {
  // Keadaan awal: belum ada jeda dan belum ada peringatan.
  return { nextAllowedAt: new Map(), warned: new Set() }
}

// Semua batas waktu yang dipakai (ms, kecuali yang bertanda detik atau jumlah). Setiap permintaan keluar wajib punya batas supaya host yang macet tidak menahan proses.
export interface WakeTimeouts {
  /** Batas satu permintaan resume. */
  resumeMs: number
  /** Batas satu permintaan baca operasi (long poll `wait` ikut dipakai sebagai batas server). */
  operationMs: number
  /** Batas panggilan exec. Perintah mulai-worker harus kembali cepat (nohup), bukan menunggu worker selesai. */
  execMs: number
  /** Batas panjang tunggu operasi di server (detik, parameter `wait`). */
  operationWaitSeconds: number
  /** Berapa kali operasi dibaca sebelum lanjut ke exec. */
  maxOperationPolls: number
  /** Jeda sebelum mengulang exec yang ditolak 409 (mesin belum siap). */
  execRetryDelayMs: number
  maxExecRetries: number  // berapa kali exec diulang bila ditolak 409
  /** Batas `simular-box wake` (menunggu box jalan; bisa lama bila box harus dinyalakan dari tidur). */
  simularWakeMs: number
  /** Batas `simular-box exec` yang menjalankan perintah mulai-worker (harus kembali cepat). */
  simularExecMs: number
}

// 60.000 ms = 1 menit: paling banyak satu percobaan per host dalam rentang ini. Kalau diubah: lebih kecil berarti lebih banyak panggilan resume; lebih besar berarti host tertidur lebih lama saat tugas baru datang.
export const WAKE_DEBOUNCE_MS = 60_000

// Nilai bawaan: resume 5 dtk, baca operasi 9 dtk (menunggu server 5 dtk, maksimal 5 kali baca), exec 20 dtk (diulang maksimal 2 kali, jeda 3 dtk), Simular wake 90 dtk dan exec 30 dtk.
// Dapat ditimpa sebagian lewat WakeDeps.timeouts (tes memakai nilai kecil).
export const DEFAULT_WAKE_TIMEOUTS: WakeTimeouts = {
  resumeMs: 5_000,  // resume: 5 detik
  operationMs: 9_000,  // baca operasi: 9 detik
  execMs: 20_000,  // exec: 20 detik
  operationWaitSeconds: 5,  // menunggu operasi di server: 5 detik
  maxOperationPolls: 5,  // baca operasi paling banyak 5 kali
  execRetryDelayMs: 3_000,  // jeda sebelum mengulang exec: 3 detik
  maxExecRetries: 2,  // exec diulang paling banyak 2 kali
  simularWakeMs: 90_000,  // wake Simular: 90 detik
  simularExecMs: 30_000,  // exec Simular: 30 detik
}

/** Hasil satu kali menjalankan CLI `simular-box`. Isi stdout sengaja tidak diteruskan. */
export interface CliRunResult {
  /** Kode keluar proses; null bila proses tidak sampai selesai (dimatikan karena batas waktu, atau gagal dijalankan). */
  exitCode: number | null
  stderr: string  // teks stderr proses
  timedOut: boolean  // true bila proses dimatikan karena melewati batas waktu
  /** Kode galat bila CLI tidak bisa dijalankan (mis. `ENOENT`, `launcher_not_found`); tidak pernah berisi kunci. */
  spawnError?: string
}

/** Penjalan CLI: `args` adalah argumen setelah `simular-box`. `env` sudah final (berisi `BOX_TOKEN`). */
// Tipe fungsi penjalan CLI: menerima argumen dan { env, timeoutMs }, mengembalikan CliRunResult. Dapat diganti tiruan di tes.
export type CliRunner = (args: string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<CliRunResult>

// Dependensi yang bisa disuntikkan (dependency injection) supaya tes tidak butuh jaringan: env, fetch, now (jam), sleep, log, state, uuid, timeouts, runCli.
export interface WakeDeps {
  /** Env yang dibaca. Bila diisi, pemeriksaan "sedang uji" dilewati (uji menyuntikkan env sendiri). */
  env?: Record<string, string | undefined>
  fetch?: typeof fetch  // fetch pengganti (tes)
  now?: () => number  // jam pengganti (tes)
  sleep?: (ms: number) => Promise<void>  // fungsi tidur pengganti (tes)
  log?: WakeLogger  // pencatat log pengganti
  state?: WakeState  // keadaan debounce pengganti
  uuid?: () => string  // pembuat UUID pengganti
  timeouts?: Partial<WakeTimeouts>  // batas waktu pengganti sebagian
  /** Penjalan CLI Simular; bawaannya `execFile` sungguhan. Uji menyuntikkan penjalan tiruan. */
  runCli?: CliRunner
}

// Alamat dasar API REST InstaBox. Endpoint yang dipakai: POST /v1/machines/{id}/resume, GET /v1/operations/{id}, POST /v1/machines/{id}/exec.
export const INSTABOX_BASE_URL = 'https://api.instabox.sh'

// Tiga nilai env wajib InstaBox: INSTABOX_API_KEY, INSTABOX_MACHINE_ID, INSTABOX_WORKER_CMD (perintah mulai-worker).
export interface InstaboxConfig {
  apiKey: string  // kunci API InstaBox
  machineId: string  // id mesin
  workerCmd: string  // perintah memulai worker
}

// Konfigurasi Simular: boxKey (env SIMULAR_BOX_KEY, dikirim sebagai BOX_TOKEN anak proses), workerCmd (env SIMULAR_WORKER_CMD), boxName (env SIMULAR_BOX_NAME, bawaan 'main').
export interface SimularConfig {
  /** Kunci pribadi (`cb_...`). Hanya dikirim sebagai env `BOX_TOKEN` anak proses. */
  boxKey: string
  workerCmd: string  // perintah memulai worker di box
  /** Nama atau id box untuk `--box`. Bawaan `main`. */
  boxName: string
}

// Nama box bawaan bila SIMULAR_BOX_NAME tidak diisi.
export const SIMULAR_DEFAULT_BOX_NAME = 'main'

// Alias tipe untuk objek env (nama -> nilai teks atau undefined).
type Env = Record<string, string | undefined>

// Menormalkan nilai env: undefined jadi '' dan spasi di tepi dibuang. Nilai kosong berarti "tidak diisi".
const clean = (v: string | undefined): string => (v ?? '').trim()

/** Konfigurasi InstaBox, atau null bila salah satu dari tiga env kosong. */
// Konfigurasi InstaBox lengkap atau null (satu saja kosong -> null, sehingga host dilewati; pemanggil mencatat peringatan "env tidak lengkap" sekali).
export function readInstaboxConfig(env: Env): InstaboxConfig | null {
  // Ambil tiga nilai env InstaBox, sudah dibersihkan.
  const apiKey = clean(env.INSTABOX_API_KEY)
  const machineId = clean(env.INSTABOX_MACHINE_ID)  // id mesin
  const workerCmd = clean(env.INSTABOX_WORKER_CMD)  // perintah worker
  // Salah satu kosong: host dilewati (null).
  if (!apiKey || !machineId || !workerCmd) return null
  // Lengkap: kembalikan konfigurasi.
  return { apiKey, machineId, workerCmd }
}

/**
 * Konfigurasi Simular box, atau null bila `SIMULAR_BOX_KEY` atau `SIMULAR_WORKER_CMD` kosong. `SIMULAR_BOX_NAME` opsional
 * (bawaan `main`); nama yang diawali `-` atau memuat spasi ditolak (null) karena bisa terbaca CLI sebagai opsi.
 */
export function readSimularConfig(env: Env): SimularConfig | null {
  // Langkah: dua env wajib (kunci dan perintah) harus terisi; nama box bawaan 'main'; nama diawali "-" atau memuat spasi ditolak (`/\s/` = karakter spasi apa pun) karena bisa terbaca CLI sebagai opsi
  // (celah injeksi argumen).
  const boxKey = clean(env.SIMULAR_BOX_KEY)
  const workerCmd = clean(env.SIMULAR_WORKER_CMD)  // perintah worker
  // Kunci atau perintah kosong: host dilewati (null).
  if (!boxKey || !workerCmd) return null
  // Nama box: dari env; bila kosong, "main".
  const boxName = clean(env.SIMULAR_BOX_NAME) || SIMULAR_DEFAULT_BOX_NAME
  // Nama box tidak boleh diawali "-" (bisa dikira opsi CLI) atau memuat spasi: tolak supaya tidak ada injeksi argumen.
  if (boxName.startsWith('-') || /\s/.test(boxName)) return null
  // Konfigurasi lengkap.
  return { boxKey, workerCmd, boxName }
}

// Pencatat log bawaan: ke console (log dan warn).
const defaultLogger: WakeLogger = {
  info: (m) => console.log(m),  // log biasa ke console
  warn: (m) => console.warn(m),  // peringatan ke console
}

/** Satu keadaan untuk seluruh proses backend: debounce harus bertahan antar-tugas. */
// Satu keadaan untuk seluruh proses: debounce harus bertahan antar-tugas, jadi tidak boleh dibuat ulang per panggilan.
const processState = createWakeState()

// "Konteks" yang diteruskan antar-fungsi: gabungan semua dependensi yang sudah diisi (fetchFn, now, sleep, log, state, uuid, t = batas waktu, env, runCli). Dibangun sekali di wakeWorkerHosts.
interface Ctx {
  fetchFn: typeof fetch  // fungsi fetch
  now: () => number  // jam (milidetik epoch)
  sleep: (ms: number) => Promise<void>  // fungsi tidur
  log: WakeLogger  // pencatat log
  state: WakeState  // keadaan debounce
  uuid: () => string  // pembuat UUID
  t: WakeTimeouts  // batas waktu (sudah diisi nilai bawaan)
  env: Env  // env yang dibaca
  runCli: CliRunner  // penjalan CLI Simular
}

// Mencatat peringatan hanya sekali per kunci (disimpan di state.warned) supaya log tidak penuh oleh pesan yang sama di setiap tugas.
function warnOnce(ctx: Ctx, key: string, message: string): void {
  // Peringatan kunci ini sudah pernah dicatat: lewati.
  if (ctx.state.warned.has(key)) return
  // Tandai sudah dicatat.
  ctx.state.warned.add(key)
  // Catat peringatan sekali.
  ctx.log.warn(message)
}

// Galat API yang sudah disederhanakan: status HTTP, code (teks kode galat), retryAfterSeconds (bila server memintanya).
interface ApiError {
  status: number  // status HTTP
  code: string  // kode galat
  retryAfterSeconds?: number  // detik tunggu yang disarankan server (opsional)
}

// Membaca galat dari respons: parse JSON badan (gagal -> null), ambil `error.code` (bila tidak ada, `http_<status>`), dan waktu tunggu dari `error.retryAfterSeconds` atau header Retry-After
// (ternary bersarang; hanya angka terbatas > 0 yang dipakai). `res.headers?.get?.(...)` = optional chaining agar aman bila headers tak ada.
async function readApiError(res: Response): Promise<ApiError> {
  // Isi badan jawaban (null bila bukan JSON).
  let body: any = null
  try {  // coba urai JSON
    body = await res.json()
  } catch {  // gagal urai
    // Badan dianggap kosong.
    body = null
  }
  // Ambil objek galat (kosong bila tak ada).
  const err = body?.error ?? {}
  // Retry-After dari badan.
  const retryBody = Number(err.retryAfterSeconds)
  // Retry-After dari header.
  const retryHeader = Number(res.headers?.get?.('retry-after'))
  // Pakai nilai badan bila angka positif; selain itu header; selain itu undefined.
  const retry = Number.isFinite(retryBody) && retryBody > 0 ? retryBody : Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined
  // Kembalikan status, kode galat (atau http_<status>), dan detik tunggu.
  return { status: res.status, code: typeof err.code === 'string' && err.code ? err.code : `http_${res.status}`, retryAfterSeconds: retry }
}

// Mencatat bahwa host dalam masa cooldown: tahan percobaan berikutnya selama maks(60 dtk, retryAfterSeconds * 1000 ms), tulis log info, dan kembalikan hasil 'cooldown'.
function cooldownResult(ctx: Ctx, host: WakeHost, err: ApiError): WakeResult {
  // Tunggu paling sedikit 60 detik (WAKE_DEBOUNCE_MS), atau sesuai saran server bila lebih lama.
  const waitMs = Math.max(WAKE_DEBOUNCE_MS, (err.retryAfterSeconds ?? 0) * 1000)
  // Tahan percobaan berikutnya sampai waktu itu.
  ctx.state.nextAllowedAt.set(host, ctx.now() + waitMs)
  // Catat info (tanpa kunci).
  ctx.log.info(
    `[worker-wake] ${host}: machine_cooldown${err.retryAfterSeconds ? `, coba lagi paling cepat ${err.retryAfterSeconds} detik lagi` : ''}; ` +
      'tugas dikerjakan worker Railway.',
  )
  // Kembalikan status cooldown.
  return { host, status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: err.retryAfterSeconds }
}

// wakeInstabox membangunkan mesin InstaBox lewat REST dalam tiga langkah:
//   1. POST /v1/machines/{id}/resume dengan header X-API-Key dan Idempotency-Key (UUID baru). 409 machine_cooldown -> hasil cooldown; 409 operation_conflict -> lanjut ke langkah 3 (operasi lain
//      sedang berjalan); 409 lain atau status gagal -> 'failed'.
//   2. Bila resume diterima (2xx), baca operasi: selama state belum 'succeeded' dan belum melewati maxOperationPolls, ambil GET /v1/operations/{id}?wait=5s. Operasi 'failed' -> 'failed'.
//      Galat baca operasi tidak menghentikan proses (exec di bawah tetap mencoba; mesin yang tidur karena diam bangun lewat exec).
//   3. POST /v1/machines/{id}/exec berisi perintah mulai-worker. Tidak idempoten, jadi hanya diulang untuk 409 (maks maxExecRetries kali, jeda execRetryDelayMs). Kode keluar bukan 0 -> 'failed',
//      0 -> 'started'. `AbortSignal.timeout(ms)` membatalkan permintaan yang melewati batas.
// Kalau diubah: menambah Idempotency-Key pada exec bisa membuat perintah sama dianggap sudah dijalankan; tanpa batas waktu, host yang macet menahan proses backend.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
async function wakeInstabox(ctx: Ctx, cfg: InstaboxConfig): Promise<WakeResult> {
  // Nama host.
  const host: WakeHost = 'instabox'
  // Id mesin di-encode agar aman di URL.
  const id = encodeURIComponent(cfg.machineId)
  // Header otentikasi memakai kunci API (tidak pernah dicatat).
  const auth = { 'X-API-Key': cfg.apiKey }

  // 1. Resume. Mesin yang sudah jalan menjawab operasi yang sudah `succeeded`, jadi aman dipanggil berulang.
  // Padanan HTTP: POST {INSTABOX_BASE_URL}/v1/machines/{id}/resume, tubuh `{}`. `encodeURIComponent` pada id mencegah karakter spesial merusak URL.
  const resumeRes = await ctx.fetchFn(`${INSTABOX_BASE_URL}/v1/machines/${id}/resume`, {
    method: 'POST',  // metode POST
    headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': ctx.uuid() },  // header: otentikasi, tipe JSON, dan Idempotency-Key berupa UUID baru
    body: '{}',  // tubuh kosong
    signal: AbortSignal.timeout(ctx.t.resumeMs),  // dibatalkan bila melewati batas resume
  })

  if (resumeRes.status === 409) {
    // Baca galat 409.
    const err = await readApiError(resumeRes)
    // Mesin sedang masa tenang (cooldown): tahan percobaan berikutnya.
    if (err.code === 'machine_cooldown') return cooldownResult(ctx, host, err)
    // operation_conflict: operasi lain sedang jalan di mesin (mis. resume dari percobaan sebelumnya). Lanjut ke exec.
    if (err.code !== 'operation_conflict') {
      // Catat peringatan penolakan.
      ctx.log.warn(`[worker-wake] instabox: resume ditolak (${err.code}).`)
      // Gagal dengan kode galat itu.
      return { host, status: 'failed', detail: err.code }
    }
  } else if (!resumeRes.ok) {
    // Baca galat selain 409.
    const err = await readApiError(resumeRes)
    // Catat peringatan.
    ctx.log.warn(`[worker-wake] instabox: resume gagal (${err.code}).`)
    // Gagal.
    return { host, status: 'failed', detail: err.code }
  } else {
    // 2. "Accepted does not mean ready": tunggu operasi selesai (dibatasi) sebelum exec.
    // Badan jawaban resume (data operasi).
    let op: any = null
    // try: baca JSON.
    try {
      // Baca JSON operasi.
      op = await resumeRes.json()
    } catch {  // badan bukan JSON
      // Operasi tidak diketahui.
      op = null
    }
    // Polling terbatas: berhenti bila operasi sukses, gagal, galat baca, atau sudah mencapai maxOperationPolls kali.
    for (let i = 0; op && typeof op.id === 'string' && op.state !== 'succeeded' && i < ctx.t.maxOperationPolls; i++) {
      // Operasi gagal di server.
      if (op.state === 'failed') {
        // Ambil kode galat.
        const code = typeof op?.error?.code === 'string' ? op.error.code : 'operation_failed'
        // Catat peringatan.
        ctx.log.warn(`[worker-wake] instabox: operasi resume gagal (${code}).`)
        // Gagal.
        return { host, status: 'failed', detail: code }
      }
      // Baca status operasi dengan long poll.
      const pollRes = await ctx.fetchFn(
        `${INSTABOX_BASE_URL}/v1/operations/${encodeURIComponent(op.id)}?wait=${ctx.t.operationWaitSeconds}s`,  // alamat operasi dengan waktu tunggu di server
        { method: 'GET', headers: auth, signal: AbortSignal.timeout(ctx.t.operationMs) },  // GET dengan otentikasi, dibatasi batas baca operasi
      )
      if (!pollRes.ok) break // exec di bawah tetap mencoba; mesin yang tidur karena diam bangun lewat exec
      // try: baca JSON operasi terbaru.
      try {
        // Perbarui operasi.
        op = await pollRes.json()
      } catch {  // jawaban bukan JSON
        // Berhenti polling.
        break
      }
    }
    // Setelah polling: operasi gagal?
    if (op?.state === 'failed') {
      // Ambil kode galat.
      const code = typeof op?.error?.code === 'string' ? op.error.code : 'operation_failed'
      // Catat peringatan.
      ctx.log.warn(`[worker-wake] instabox: operasi resume gagal (${code}).`)
      // Gagal.
      return { host, status: 'failed', detail: code }
    }
  }

  // 3. Exec: jalankan perintah mulai-worker. Tidak idempoten (tanpa Idempotency-Key), jadi hanya diulang untuk 409
  // (perintah belum mulai); start-singgah.sh memakai kunci berkas sehingga ulangan tidak menggandakan worker.
  // Loop tanpa batas atas eksplisit (`; ;`): keluar lewat return (berhasil, gagal, atau cooldown) atau lanjut `continue` untuk percobaan ulang 409. Batas percobaan dijaga `attempt < maxExecRetries`.
  // `timeoutSeconds` di tubuh = batas exec di sisi server (batas klien dikurangi 5 detik, minimal 1).
  for (let attempt = 0; ; attempt++) {
    // Kirim perintah mulai-worker ke mesin.
    const execRes = await ctx.fetchFn(`${INSTABOX_BASE_URL}/v1/machines/${id}/exec`, {
      method: 'POST',  // metode POST
      headers: { ...auth, 'Content-Type': 'application/json' },  // header otentikasi dan JSON (tanpa Idempotency-Key)
      body: JSON.stringify({ cmd: cfg.workerCmd, timeoutSeconds: Math.max(1, Math.floor(ctx.t.execMs / 1000) - 5) }),  // tubuh: perintah dan batas server (batas klien dikurangi 5 detik, minimal 1 detik)
      signal: AbortSignal.timeout(ctx.t.execMs),  // dibatalkan bila melewati batas exec
    })
    // exec diterima (2xx).
    if (execRes.ok) {
      // Hasil exec.
      let result: any = null
      // try: baca JSON hasil.
      try {
        // Baca JSON hasil.
        result = await execRes.json()
      } catch {  // bukan JSON
        // Hasil tidak diketahui.
        result = null
      }
      // Kode keluar perintah (0 bila tidak dilaporkan).
      const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : 0
      // Kode keluar bukan 0: perintah gagal.
      if (exitCode !== 0) {
        // Catat peringatan.
        ctx.log.warn(`[worker-wake] instabox: perintah worker selesai dengan kode ${exitCode}.`)
        // Gagal dengan kode keluar itu.
        return { host, status: 'failed', detail: `exit_${exitCode}` }
      }
      // Sukses: catat info.
      ctx.log.info('[worker-wake] instabox: mesin dibangunkan dan perintah worker dijalankan.')
      // Status started.
      return { host, status: 'started' }
    }
    // exec ditolak: baca galat.
    const err = await readApiError(execRes)
    // Cooldown: tahan percobaan.
    if (err.code === 'machine_cooldown') return cooldownResult(ctx, host, err)
    // 409 (mesin belum siap) dan masih ada jatah ulang:
    if (execRes.status === 409 && attempt < ctx.t.maxExecRetries) {
      // tunggu jeda lalu ulangi.
      await ctx.sleep(ctx.t.execRetryDelayMs)
      // Ulangi loop.
      continue
    }
    // Gagal permanen: catat peringatan.
    ctx.log.warn(`[worker-wake] instabox: exec gagal (${err.code}).`)
    // Gagal dengan kode galat.
    return { host, status: 'failed', detail: err.code }
  }
}

/** Env backend yang boleh diteruskan ke CLI Simular. Selain ini (termasuk SIMULAR_BOX_KEY dan rahasia lain) tidak ikut. */
// Daftar putih (allowlist) nama env backend yang boleh diteruskan ke CLI Simular: jalur program, lokasi, proxy, sertifikat. SEMUA yang lain (termasuk rahasia lain) tidak ikut. Kalau diubah: menambah
// nama env berisi rahasia bisa membocorkannya ke proses anak.
const SIMULAR_ENV_PASSTHROUGH = [
  'PATH',  // jalur program
  'HOME',  // direktori rumah
  'USER',  // nama pengguna
  'LANG',  // bahasa
  'LC_ALL',  // lokal
  'LC_CTYPE',  // jenis karakter lokal
  'TMPDIR',  // direktori sementara
  'TZ',  // zona waktu
  'XDG_CONFIG_HOME',  // folder konfigurasi
  'XDG_STATE_HOME',  // folder status
  'XDG_CACHE_HOME',  // folder cache
  'SSL_CERT_FILE',  // berkas sertifikat
  'SSL_CERT_DIR',  // folder sertifikat
  'NODE_EXTRA_CA_CERTS',  // sertifikat CA tambahan untuk Node
  'HTTPS_PROXY',  // proxy HTTPS
  'HTTP_PROXY',  // proxy HTTP
  'NO_PROXY',  // daftar yang tidak lewat proxy
  'https_proxy',  // proxy HTTPS (huruf kecil)
  'http_proxy',  // proxy HTTP (huruf kecil)
  'no_proxy',  // daftar tanpa proxy (huruf kecil)
  // Penggantian binary milik launcher (dipakai uji dan pemasangan khusus).
  'SIMULAR_BOX_BINARY',
]

/** Env anak proses: salinan minimal dari env backend, ditambah `BOX_TOKEN` (menang atas sign-in tersimpan). */
// Membangun env anak proses: salin hanya nama yang ada di daftar putih dan tidak kosong, lalu tambahkan BOX_TOKEN = kunci pribadi (menang atas sign-in tersimpan CLI).
export function buildSimularEnv(source: Env, boxKey: string): Record<string, string> {
  // Env anak proses mulai kosong.
  const out: Record<string, string> = {}
  // Salin hanya nama yang ada di daftar putih.
  for (const name of SIMULAR_ENV_PASSTHROUGH) {
    // Nilai env.
    const v = source[name]
    // Salin hanya yang berupa teks tidak kosong.
    if (typeof v === 'string' && v !== '') out[name] = v
  }
  // Tambahkan token box (BOX_TOKEN) dari kunci Simular.
  out.BOX_TOKEN = boxKey
  // Kembalikan env minimal.
  return out
}

/** Jalur pembungkus `bin/simular-box.js` milik paket `@simular-ai/box` yang terpasang. Melempar bila paket tidak ada. */
// `createRequire(import.meta.url).resolve(...)` mencari path file pembungkus `bin/simular-box.js` di dalam paket npm @simular-ai/box; melempar galat bila paket tidak terpasang (ditangkap pemanggil).
export function resolveSimularLauncher(): string {
  // Cari lokasi pembungkus CLI di paket yang terpasang.
  return createRequire(import.meta.url).resolve('@simular-ai/box/bin/simular-box.js')
}

/**
 * Penjalan CLI bawaan: `execFile` tanpa shell, `process.execPath` + pembungkus paket. Tidak pernah menolak (reject);
 * semua kegagalan menjadi `CliRunResult`. Argumen tidak pernah memuat kunci (kunci hanya di `opts.env`).
 */
// Penjalan CLI bawaan, mengembalikan Promise<CliRunResult> yang TIDAK pernah ditolak. Langkah: cari launcher (tidak ketemu -> spawnError 'launcher_not_found'); jalankan `execFile(node, [launcher, ...args])`
// dengan env minimal, batas waktu (dibunuh SIGKILL bila lewat), buffer keluaran maksimal 256 KiB, windowsHide. Callback mengklasifikasikan hasil: tanpa galat -> exitCode 0; kode keluar numerik -> exitCode itu;
// buffer terlampaui -> 'output_too_large'; dibunuh SIGKILL -> timedOut; selain itu spawnError berisi kode galat. Isi stdout sengaja tidak diteruskan.
export const defaultSimularRunner: CliRunner = (args, { env, timeoutMs }) =>
  new Promise<CliRunResult>((resolve) => {  // Promise yang tidak pernah ditolak
    let launcher: string  // jalur launcher
    // try: cari launcher.
    try {
      // Cari jalur launcher.
      launcher = resolveSimularLauncher()
    } catch {  // launcher tidak ditemukan
      // Selesai dengan galat launcher_not_found.
      resolve({ exitCode: null, stderr: '', timedOut: false, spawnError: 'launcher_not_found' })
      // Keluar.
      return
    }
    // try: jalankan proses.
    try {
      // execFile menjalankan program tanpa shell.
      execFile(
        process.execPath,  // Node yang sedang berjalan
        [launcher, ...args],  // launcher diikuti argumen
        { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true, encoding: 'utf8' },  // env minimal, batas waktu, mati paksa (SIGKILL), buffer keluaran 256 KiB, tanpa jendela, teks UTF-8
        (err, _stdout, stderr) => {  // callback setelah proses selesai
          // Teks stderr (kosong bila bukan teks).
          const errText = typeof stderr === 'string' ? stderr : ''
          // Tanpa galat: kode keluar 0.
          if (!err) return resolve({ exitCode: 0, stderr: errText, timedOut: false })
          // Perluas tipe galat dengan kode, penanda killed, dan signal.
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
          // Kode keluar berupa angka: proses selesai dengan kode itu.
          if (typeof e.code === 'number') return resolve({ exitCode: e.code, stderr: errText, timedOut: false })
          // Buffer keluaran terlampaui.
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            // Selesai: output_too_large.
            return resolve({ exitCode: null, stderr: errText, timedOut: false, spawnError: 'output_too_large' })
          }
          // Dimatikan paksa: lewat batas waktu.
          if (e.killed && e.signal === 'SIGKILL') return resolve({ exitCode: null, stderr: errText, timedOut: true })
          // Kode galat teks, atau signal_<nama>, atau spawn_error.
          const code = typeof e.code === 'string' && e.code ? e.code : e.signal ? `signal_${e.signal}` : 'spawn_error'
          // Selesai dengan spawnError itu.
          resolve({ exitCode: null, stderr: errText, timedOut: false, spawnError: code })
        },
      )
    } catch {  // galat saat menjalankan
      // Selesai dengan spawn_error.
      resolve({ exitCode: null, stderr: '', timedOut: false, spawnError: 'spawn_error' })
    }
  })

/** Satu baris stderr yang aman dicatat: kunci dan perintah disamarkan lebih dulu, baru dipotong. */
// Menyiapkan satu baris stderr yang aman dicatat: buang kode warna ANSI (regex `\x1b\[[0-9;]*[A-Za-z]`), ganti setiap rahasia dengan "[disamarkan]" (`split(s).join(...)` = ganti semua kemunculan),
// samarkan token berawalan "cb_" (`\bcb_[A-Za-z0-9_-]{4,}`), rapatkan spasi, potong 200 karakter.
function safeSnippet(text: string, secrets: string[]): string {
  // Buang kode warna terminal (ANSI).
  let out = (text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  // Ganti setiap rahasia dengan "[disamarkan]".
  for (const s of secrets) if (s) out = out.split(s).join('[disamarkan]')
  // Samarkan token berawalan cb_, rapatkan spasi, buang spasi pinggir.
  out = out.replace(/\bcb_[A-Za-z0-9_-]{4,}/g, '[disamarkan]').replace(/\s+/g, ' ').trim()
  // Potong 200 karakter.
  return out.slice(0, 200)
}

// wakeSimular: dua langkah CLI. Pertama tahan percobaan lain selama kedua langkah berjalan (nextAllowedAt = mulai + maks(debounce, batas wake + batas exec)); di blok `finally` dikembalikan ke debounce biasa.
//   1. `simular-box wake --box <nama>`: bangunkan atau nyalakan box dan tunggu jalan. Timeout atau gagal dijalankan -> 'failed'; kode keluar 6 -> 'cooldown' (antre menunggu tempat); kode lain bukan 0 -> 'failed'.
//   2. `simular-box exec --box <nama> --sh <perintah>`: jalankan perintah mulai-worker. Tidak diulang. Bukan 0 -> 'failed'; 0 -> 'started'.
// Pesan galat dari stderr lewat safeSnippet (rahasia disamarkan).
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
async function wakeSimular(ctx: Ctx, cfg: SimularConfig): Promise<WakeResult> {
  // Nama host.
  const host: WakeHost = 'simular'
  // Waktu mulai.
  const startedAt = ctx.now()
  // Dua langkah CLI bisa lebih lama dari jeda debounce: tahan percobaan lain selama masih berjalan, lalu kembalikan ke
  // debounce biasa (paling banyak satu percobaan per WAKE_DEBOUNCE_MS sejak mulai).
  ctx.state.nextAllowedAt.set(host, startedAt + Math.max(WAKE_DEBOUNCE_MS, ctx.t.simularWakeMs + ctx.t.simularExecMs))
  // try: finally di bawah selalu menetapkan jeda berikutnya.
  try {
    // Env anak proses.
    const env = buildSimularEnv(ctx.env, cfg.boxKey)
    // Rahasia yang harus disamarkan di log.
    const secrets = [cfg.boxKey, cfg.workerCmd]
    // Membuat potongan stderr yang aman untuk log, dengan awalan spasi; kosong bila tidak ada stderr.
    const note = (r: CliRunResult): string => {
      // Potongan stderr yang aman.
      const s = safeSnippet(r.stderr, secrets)
      // Diawali spasi; kosong bila tak ada stderr.
      return s ? ` stderr: ${s}` : ''
    }

    // 1. Wake: bangunkan atau nyalakan box dan tunggu sampai jalan. Kode 6 = antre menunggu tempat.
    const wake = await ctx.runCli(['wake', '--box', cfg.boxName], { env, timeoutMs: ctx.t.simularWakeMs })
    // Wake melewati batas waktu.
    if (wake.timedOut) {
      // Catat peringatan.
      ctx.log.warn('[worker-wake] simular: wake melewati batas waktu.')
      // Gagal: timeout.
      return { host, status: 'failed', detail: 'timeout' }
    }
    // CLI tidak bisa dijalankan.
    if (wake.spawnError) {
      // Catat peringatan.
      ctx.log.warn(`[worker-wake] simular: CLI tidak bisa dijalankan (${wake.spawnError}).`)
      // Gagal: spawn.
      return { host, status: 'failed', detail: `spawn_${wake.spawnError}` }
    }
    // Kode keluar 6: box antre menunggu tempat.
    if (wake.exitCode === 6) {
      // Catat info.
      ctx.log.info('[worker-wake] simular: queued, box antre menunggu tempat; tugas dikerjakan worker Railway.')
      // Status cooldown (queued).
      return { host, status: 'cooldown', detail: 'queued' }
    }
    // Kode keluar bukan 0: wake gagal.
    if (wake.exitCode !== 0) {
      // Catat peringatan dengan stderr yang aman.
      ctx.log.warn(`[worker-wake] simular: wake gagal (kode ${wake.exitCode}).${note(wake)}`)
      // Gagal.
      return { host, status: 'failed', detail: `wake_exit_${wake.exitCode}` }
    }

    // 2. Exec: jalankan perintah mulai-worker. Tidak diulang; start-singgah.sh memakai kunci berkas sehingga ulangan
    // dari tugas berikutnya tidak menggandakan worker.
    const exec = await ctx.runCli(['exec', '--box', cfg.boxName, '--sh', cfg.workerCmd], { env, timeoutMs: ctx.t.simularExecMs })
    // Exec melewati batas waktu.
    if (exec.timedOut) {
      // Catat peringatan.
      ctx.log.warn('[worker-wake] simular: exec melewati batas waktu.')
      // Gagal: timeout.
      return { host, status: 'failed', detail: 'timeout' }
    }
    // CLI tidak bisa dijalankan.
    if (exec.spawnError) {
      // Catat peringatan.
      ctx.log.warn(`[worker-wake] simular: CLI tidak bisa dijalankan (${exec.spawnError}).`)
      // Gagal: spawn.
      return { host, status: 'failed', detail: `spawn_${exec.spawnError}` }
    }
    // Kode keluar bukan 0: perintah worker gagal.
    if (exec.exitCode !== 0) {
      // Catat peringatan.
      ctx.log.warn(`[worker-wake] simular: perintah worker selesai dengan kode ${exec.exitCode}.${note(exec)}`)
      // Gagal.
      return { host, status: 'failed', detail: `exit_${exec.exitCode}` }
    }
    // Sukses: catat info.
    ctx.log.info('[worker-wake] simular: box dibangunkan dan perintah worker dijalankan.')
    // Status started.
    return { host, status: 'started' }
  // `finally` selalu jalan (sukses, gagal, atau galat): tetapkan jeda berikutnya = maks(mulai + debounce biasa, sekarang), mengakhiri penahanan lama dari awal fungsi.
  } finally {
    // Tetapkan jeda berikutnya.
    ctx.state.nextAllowedAt.set(host, Math.max(startedAt + WAKE_DEBOUNCE_MS, ctx.now()))
  }
}

/**
 * Bangunkan semua host yang konfigurasinya lengkap. Tidak pernah melempar: tiap host dibungkus try/catch dan galatnya
 * menjadi hasil `failed`. Mengembalikan satu hasil per host yang dikonfigurasi (hasil kosong = env tidak ada).
 */
// wakeWorkerHosts: langkah kerja: (1) env bukan injeksi tes dan sedang runtime tes -> hasil kosong (tidak ada panggilan keluar); (2) bangun Ctx dengan dependensi atau bawaan; (3) kelompok env yang terisi
// sebagian dicatat peringatan sekali; (4) kumpulkan host yang konfigurasinya lengkap; (5) untuk tiap host: bila masih dalam jeda -> 'debounced'; jika tidak, tetapkan jeda SEBELUM memanggil jaringan
// (supaya tugas yang masuk bersamaan tidak memicu panggilan kedua), jalankan; galat apa pun -> hasil 'failed' (TimeoutError atau AbortError dicatat 'timeout', lainnya 'network_error'). Seluruh fungsi dibungkus try/catch.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
export async function wakeWorkerHosts(deps: WakeDeps = {}): Promise<WakeResult[]> {
  // Daftar hasil per host.
  const results: WakeResult[] = []
  // try: pemanggil tidak boleh terganggu apa pun yang terjadi.
  try {
    // Env: suntikan (tes) atau process.env.
    const env = deps.env ?? process.env
    // Sedang runtime tes dan env tidak disuntikkan: tidak melakukan apa-apa.
    if (!deps.env && isTestRuntime()) return results
    // Susun konteks dari dependensi (nilai bawaan bila tidak disuntikkan).
    const ctx: Ctx = {
      fetchFn: deps.fetch ?? fetch,  // fetch
      now: deps.now ?? Date.now,  // jam
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),  // tidur
      log: deps.log ?? defaultLogger,  // log
      state: deps.state ?? processState,  // keadaan debounce
      uuid: deps.uuid ?? randomUUID,  // UUID
      t: { ...DEFAULT_WAKE_TIMEOUTS, ...(deps.timeouts ?? {}) },  // batas waktu bawaan, ditimpa sebagian
      env,  // env
      runCli: deps.runCli ?? defaultSimularRunner,  // penjalan CLI
    }

    // Daftar kelompok env wajib: bila sebagian terisi tetapi tidak semua, host dilewati dan satu peringatan dicatat berisi NAMA env yang kurang (bukan nilainya).
    const partial = [
      ['INSTABOX_API_KEY', 'INSTABOX_MACHINE_ID', 'INSTABOX_WORKER_CMD'],  // kelompok env wajib InstaBox
      ['SIMULAR_BOX_KEY', 'SIMULAR_WORKER_CMD'],  // kelompok env wajib Simular
    ]
    // Untuk tiap kelompok: terisi sebagian tetapi tidak semua berarti peringatan.
    for (const names of partial) {
      // Nama env yang terisi.
      const set = names.filter((n) => clean(env[n]))
      // Terisi sebagian.
      if (set.length > 0 && set.length < names.length) {
        // Peringatan sekali: sebutkan nama env yang kurang.
        warnOnce(ctx, `partial:${names[0]}`, `[worker-wake] env tidak lengkap, host dilewati. Kurang: ${names.filter((n) => !clean(env[n])).join(', ')}`)
      }
    }

    // Daftar host siap pakai: tiap entri berisi nama dan fungsi `run`. Simular dengan konfigurasi lengkap tetapi nama box tidak valid diberi peringatan khusus.
    const hosts: Array<{ host: WakeHost; run: () => Promise<WakeResult> | WakeResult }> = []
    // Konfigurasi InstaBox.
    const instabox = readInstaboxConfig(env)
    // Lengkap: tambahkan host.
    if (instabox) hosts.push({ host: 'instabox', run: () => wakeInstabox(ctx, instabox) })
    // Konfigurasi Simular.
    const simular = readSimularConfig(env)
    // Lengkap: tambahkan host.
    if (simular) hosts.push({ host: 'simular', run: () => wakeSimular(ctx, simular) })
    // Dua env wajib Simular terisi tetapi konfigurasinya ditolak (nama box tidak valid).
    else if (clean(env.SIMULAR_BOX_KEY) && clean(env.SIMULAR_WORKER_CMD)) {
      // Peringatan sekali.
      warnOnce(ctx, 'simular-box-name', '[worker-wake] SIMULAR_BOX_NAME tidak valid (diawali "-" atau memuat spasi), host simular dilewati.')
    }

    // Untuk tiap host yang siap.
    for (const { host, run } of hosts) {
      // Waktu sekarang.
      const t = ctx.now()
      // Waktu paling awal boleh mencoba lagi.
      const next = ctx.state.nextAllowedAt.get(host) ?? 0
      // Belum waktunya: debounce.
      if (t < next) {
        // Catat hasil debounced.
        results.push({ host, status: 'debounced' })
        // Lanjut ke host berikutnya.
        continue
      }
      // Dicatat sebelum jaringan dipanggil: tugas yang masuk bersamaan tidak memicu panggilan kedua.
      ctx.state.nextAllowedAt.set(host, t + WAKE_DEBOUNCE_MS)
      // try: jalankan host.
      try {
        // Simpan hasilnya.
        results.push(await run())
      } catch (e) {  // galat jaringan atau timeout
        // Nama galat.
        const name = (e as { name?: string } | null)?.name
        // TimeoutError atau AbortError menjadi timeout; selain itu network_error.
        const detail = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error'
        // Catat peringatan.
        ctx.log.warn(`[worker-wake] ${host}: gagal (${detail}).`)
        // Hasil failed.
        results.push({ host, status: 'failed', detail })
      }
    }
  } catch {  // galat tak terduga
    // Pembangun ini tidak boleh mengganggu pemanggilnya, apa pun yang terjadi.
  }
  // Kembalikan semua hasil (kosong bila tidak ada host).
  return results
}

export type WorkerWakeTrigger = () => void

/**
 * Titik panggil untuk antrean: mulai bangunkan dan langsung kembali. Tidak mengembalikan promise dan tidak melempar,
 * jadi pemanggil tidak punya alasan menunggu atau menangkap apa pun.
 */
// triggerWorkerWake: `void wakeWorkerHosts(deps).catch(() => undefined)` = jalankan tanpa menunggu (`void` menandai promise sengaja diabaikan) dan telan galat. Fungsi ini sinkron dan mengembalikan
// undefined, sehingga pemanggil tidak punya alasan menunggu. Kalau diubah: menambah `await` membuat balasan persetujuan menunggu panggilan jaringan ke host tambahan.
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
export function triggerWorkerWake(deps: WakeDeps = {}): void {
  // try: galat sinkron tidak boleh lolos.
  try {
    // Jalankan di latar belakang tanpa menunggu; galat asinkron ditelan.
    void wakeWorkerHosts(deps).catch(() => undefined)
  } catch {  // galat sinkron ditelan
    // ditelan: lihat catatan di atas
  }
}
