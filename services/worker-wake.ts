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
  host: WakeHost
  status: WakeStatus
  /** Kode galat atau keterangan singkat; tidak pernah berisi kunci. */
  detail?: string
  retryAfterSeconds?: number
}

// Antarmuka pencatat log minimal (info dan warn) supaya tes bisa menangkap log tanpa console sungguhan.
export interface WakeLogger {
  info(message: string): void
  warn(message: string): void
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
  maxExecRetries: number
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
  resumeMs: 5_000,
  operationMs: 9_000,
  execMs: 20_000,
  operationWaitSeconds: 5,
  maxOperationPolls: 5,
  execRetryDelayMs: 3_000,
  maxExecRetries: 2,
  simularWakeMs: 90_000,
  simularExecMs: 30_000,
}

/** Hasil satu kali menjalankan CLI `simular-box`. Isi stdout sengaja tidak diteruskan. */
export interface CliRunResult {
  /** Kode keluar proses; null bila proses tidak sampai selesai (dimatikan karena batas waktu, atau gagal dijalankan). */
  exitCode: number | null
  stderr: string
  timedOut: boolean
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
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: WakeLogger
  state?: WakeState
  uuid?: () => string
  timeouts?: Partial<WakeTimeouts>
  /** Penjalan CLI Simular; bawaannya `execFile` sungguhan. Uji menyuntikkan penjalan tiruan. */
  runCli?: CliRunner
}

// Alamat dasar API REST InstaBox. Endpoint yang dipakai: POST /v1/machines/{id}/resume, GET /v1/operations/{id}, POST /v1/machines/{id}/exec.
export const INSTABOX_BASE_URL = 'https://api.instabox.sh'

// Tiga nilai env wajib InstaBox: INSTABOX_API_KEY, INSTABOX_MACHINE_ID, INSTABOX_WORKER_CMD (perintah mulai-worker).
export interface InstaboxConfig {
  apiKey: string
  machineId: string
  workerCmd: string
}

// Konfigurasi Simular: boxKey (env SIMULAR_BOX_KEY, dikirim sebagai BOX_TOKEN anak proses), workerCmd (env SIMULAR_WORKER_CMD), boxName (env SIMULAR_BOX_NAME, bawaan 'main').
export interface SimularConfig {
  /** Kunci pribadi (`cb_...`). Hanya dikirim sebagai env `BOX_TOKEN` anak proses. */
  boxKey: string
  workerCmd: string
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
  const apiKey = clean(env.INSTABOX_API_KEY)
  const machineId = clean(env.INSTABOX_MACHINE_ID)
  const workerCmd = clean(env.INSTABOX_WORKER_CMD)
  if (!apiKey || !machineId || !workerCmd) return null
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
  const workerCmd = clean(env.SIMULAR_WORKER_CMD)
  if (!boxKey || !workerCmd) return null
  const boxName = clean(env.SIMULAR_BOX_NAME) || SIMULAR_DEFAULT_BOX_NAME
  if (boxName.startsWith('-') || /\s/.test(boxName)) return null
  return { boxKey, workerCmd, boxName }
}

// Pencatat log bawaan: ke console (log dan warn).
const defaultLogger: WakeLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
}

/** Satu keadaan untuk seluruh proses backend: debounce harus bertahan antar-tugas. */
// Satu keadaan untuk seluruh proses: debounce harus bertahan antar-tugas, jadi tidak boleh dibuat ulang per panggilan.
const processState = createWakeState()

// "Konteks" yang diteruskan antar-fungsi: gabungan semua dependensi yang sudah diisi (fetchFn, now, sleep, log, state, uuid, t = batas waktu, env, runCli). Dibangun sekali di wakeWorkerHosts.
interface Ctx {
  fetchFn: typeof fetch
  now: () => number
  sleep: (ms: number) => Promise<void>
  log: WakeLogger
  state: WakeState
  uuid: () => string
  t: WakeTimeouts
  env: Env
  runCli: CliRunner
}

// Mencatat peringatan hanya sekali per kunci (disimpan di state.warned) supaya log tidak penuh oleh pesan yang sama di setiap tugas.
function warnOnce(ctx: Ctx, key: string, message: string): void {
  if (ctx.state.warned.has(key)) return
  ctx.state.warned.add(key)
  ctx.log.warn(message)
}

// Galat API yang sudah disederhanakan: status HTTP, code (teks kode galat), retryAfterSeconds (bila server memintanya).
interface ApiError {
  status: number
  code: string
  retryAfterSeconds?: number
}

// Membaca galat dari respons: parse JSON badan (gagal -> null), ambil `error.code` (bila tidak ada, `http_<status>`), dan waktu tunggu dari `error.retryAfterSeconds` atau header Retry-After
// (ternary bersarang; hanya angka terbatas > 0 yang dipakai). `res.headers?.get?.(...)` = optional chaining agar aman bila headers tak ada.
async function readApiError(res: Response): Promise<ApiError> {
  let body: any = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  const err = body?.error ?? {}
  const retryBody = Number(err.retryAfterSeconds)
  const retryHeader = Number(res.headers?.get?.('retry-after'))
  const retry = Number.isFinite(retryBody) && retryBody > 0 ? retryBody : Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : undefined
  return { status: res.status, code: typeof err.code === 'string' && err.code ? err.code : `http_${res.status}`, retryAfterSeconds: retry }
}

// Mencatat bahwa host dalam masa cooldown: tahan percobaan berikutnya selama maks(60 dtk, retryAfterSeconds * 1000 ms), tulis log info, dan kembalikan hasil 'cooldown'.
function cooldownResult(ctx: Ctx, host: WakeHost, err: ApiError): WakeResult {
  const waitMs = Math.max(WAKE_DEBOUNCE_MS, (err.retryAfterSeconds ?? 0) * 1000)
  ctx.state.nextAllowedAt.set(host, ctx.now() + waitMs)
  ctx.log.info(
    `[worker-wake] ${host}: machine_cooldown${err.retryAfterSeconds ? `, coba lagi paling cepat ${err.retryAfterSeconds} detik lagi` : ''}; ` +
      'tugas dikerjakan worker Railway.',
  )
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
  const host: WakeHost = 'instabox'
  const id = encodeURIComponent(cfg.machineId)
  const auth = { 'X-API-Key': cfg.apiKey }

  // 1. Resume. Mesin yang sudah jalan menjawab operasi yang sudah `succeeded`, jadi aman dipanggil berulang.
  // Padanan HTTP: POST {INSTABOX_BASE_URL}/v1/machines/{id}/resume, tubuh `{}`. `encodeURIComponent` pada id mencegah karakter spesial merusak URL.
  const resumeRes = await ctx.fetchFn(`${INSTABOX_BASE_URL}/v1/machines/${id}/resume`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'Idempotency-Key': ctx.uuid() },
    body: '{}',
    signal: AbortSignal.timeout(ctx.t.resumeMs),
  })

  if (resumeRes.status === 409) {
    const err = await readApiError(resumeRes)
    if (err.code === 'machine_cooldown') return cooldownResult(ctx, host, err)
    // operation_conflict: operasi lain sedang jalan di mesin (mis. resume dari percobaan sebelumnya). Lanjut ke exec.
    if (err.code !== 'operation_conflict') {
      ctx.log.warn(`[worker-wake] instabox: resume ditolak (${err.code}).`)
      return { host, status: 'failed', detail: err.code }
    }
  } else if (!resumeRes.ok) {
    const err = await readApiError(resumeRes)
    ctx.log.warn(`[worker-wake] instabox: resume gagal (${err.code}).`)
    return { host, status: 'failed', detail: err.code }
  } else {
    // 2. "Accepted does not mean ready": tunggu operasi selesai (dibatasi) sebelum exec.
    let op: any = null
    try {
      op = await resumeRes.json()
    } catch {
      op = null
    }
    // Polling terbatas: berhenti bila operasi sukses, gagal, galat baca, atau sudah mencapai maxOperationPolls kali.
    for (let i = 0; op && typeof op.id === 'string' && op.state !== 'succeeded' && i < ctx.t.maxOperationPolls; i++) {
      if (op.state === 'failed') {
        const code = typeof op?.error?.code === 'string' ? op.error.code : 'operation_failed'
        ctx.log.warn(`[worker-wake] instabox: operasi resume gagal (${code}).`)
        return { host, status: 'failed', detail: code }
      }
      const pollRes = await ctx.fetchFn(
        `${INSTABOX_BASE_URL}/v1/operations/${encodeURIComponent(op.id)}?wait=${ctx.t.operationWaitSeconds}s`,
        { method: 'GET', headers: auth, signal: AbortSignal.timeout(ctx.t.operationMs) },
      )
      if (!pollRes.ok) break // exec di bawah tetap mencoba; mesin yang tidur karena diam bangun lewat exec
      try {
        op = await pollRes.json()
      } catch {
        break
      }
    }
    if (op?.state === 'failed') {
      const code = typeof op?.error?.code === 'string' ? op.error.code : 'operation_failed'
      ctx.log.warn(`[worker-wake] instabox: operasi resume gagal (${code}).`)
      return { host, status: 'failed', detail: code }
    }
  }

  // 3. Exec: jalankan perintah mulai-worker. Tidak idempoten (tanpa Idempotency-Key), jadi hanya diulang untuk 409
  // (perintah belum mulai); start-singgah.sh memakai kunci berkas sehingga ulangan tidak menggandakan worker.
  // Loop tanpa batas atas eksplisit (`; ;`): keluar lewat return (berhasil, gagal, atau cooldown) atau lanjut `continue` untuk percobaan ulang 409. Batas percobaan dijaga `attempt < maxExecRetries`.
  // `timeoutSeconds` di tubuh = batas exec di sisi server (batas klien dikurangi 5 detik, minimal 1).
  for (let attempt = 0; ; attempt++) {
    const execRes = await ctx.fetchFn(`${INSTABOX_BASE_URL}/v1/machines/${id}/exec`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: cfg.workerCmd, timeoutSeconds: Math.max(1, Math.floor(ctx.t.execMs / 1000) - 5) }),
      signal: AbortSignal.timeout(ctx.t.execMs),
    })
    if (execRes.ok) {
      let result: any = null
      try {
        result = await execRes.json()
      } catch {
        result = null
      }
      const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : 0
      if (exitCode !== 0) {
        ctx.log.warn(`[worker-wake] instabox: perintah worker selesai dengan kode ${exitCode}.`)
        return { host, status: 'failed', detail: `exit_${exitCode}` }
      }
      ctx.log.info('[worker-wake] instabox: mesin dibangunkan dan perintah worker dijalankan.')
      return { host, status: 'started' }
    }
    const err = await readApiError(execRes)
    if (err.code === 'machine_cooldown') return cooldownResult(ctx, host, err)
    if (execRes.status === 409 && attempt < ctx.t.maxExecRetries) {
      await ctx.sleep(ctx.t.execRetryDelayMs)
      continue
    }
    ctx.log.warn(`[worker-wake] instabox: exec gagal (${err.code}).`)
    return { host, status: 'failed', detail: err.code }
  }
}

/** Env backend yang boleh diteruskan ke CLI Simular. Selain ini (termasuk SIMULAR_BOX_KEY dan rahasia lain) tidak ikut. */
// Daftar putih (allowlist) nama env backend yang boleh diteruskan ke CLI Simular: jalur program, lokasi, proxy, sertifikat. SEMUA yang lain (termasuk rahasia lain) tidak ikut. Kalau diubah: menambah
// nama env berisi rahasia bisa membocorkannya ke proses anak.
const SIMULAR_ENV_PASSTHROUGH = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  // Penggantian binary milik launcher (dipakai uji dan pemasangan khusus).
  'SIMULAR_BOX_BINARY',
]

/** Env anak proses: salinan minimal dari env backend, ditambah `BOX_TOKEN` (menang atas sign-in tersimpan). */
// Membangun env anak proses: salin hanya nama yang ada di daftar putih dan tidak kosong, lalu tambahkan BOX_TOKEN = kunci pribadi (menang atas sign-in tersimpan CLI).
export function buildSimularEnv(source: Env, boxKey: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of SIMULAR_ENV_PASSTHROUGH) {
    const v = source[name]
    if (typeof v === 'string' && v !== '') out[name] = v
  }
  out.BOX_TOKEN = boxKey
  return out
}

/** Jalur pembungkus `bin/simular-box.js` milik paket `@simular-ai/box` yang terpasang. Melempar bila paket tidak ada. */
// `createRequire(import.meta.url).resolve(...)` mencari path file pembungkus `bin/simular-box.js` di dalam paket npm @simular-ai/box; melempar galat bila paket tidak terpasang (ditangkap pemanggil).
export function resolveSimularLauncher(): string {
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
  new Promise<CliRunResult>((resolve) => {
    let launcher: string
    try {
      launcher = resolveSimularLauncher()
    } catch {
      resolve({ exitCode: null, stderr: '', timedOut: false, spawnError: 'launcher_not_found' })
      return
    }
    try {
      execFile(
        process.execPath,
        [launcher, ...args],
        { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true, encoding: 'utf8' },
        (err, _stdout, stderr) => {
          const errText = typeof stderr === 'string' ? stderr : ''
          if (!err) return resolve({ exitCode: 0, stderr: errText, timedOut: false })
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null }
          if (typeof e.code === 'number') return resolve({ exitCode: e.code, stderr: errText, timedOut: false })
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            return resolve({ exitCode: null, stderr: errText, timedOut: false, spawnError: 'output_too_large' })
          }
          if (e.killed && e.signal === 'SIGKILL') return resolve({ exitCode: null, stderr: errText, timedOut: true })
          const code = typeof e.code === 'string' && e.code ? e.code : e.signal ? `signal_${e.signal}` : 'spawn_error'
          resolve({ exitCode: null, stderr: errText, timedOut: false, spawnError: code })
        },
      )
    } catch {
      resolve({ exitCode: null, stderr: '', timedOut: false, spawnError: 'spawn_error' })
    }
  })

/** Satu baris stderr yang aman dicatat: kunci dan perintah disamarkan lebih dulu, baru dipotong. */
// Menyiapkan satu baris stderr yang aman dicatat: buang kode warna ANSI (regex `\x1b\[[0-9;]*[A-Za-z]`), ganti setiap rahasia dengan "[disamarkan]" (`split(s).join(...)` = ganti semua kemunculan),
// samarkan token berawalan "cb_" (`\bcb_[A-Za-z0-9_-]{4,}`), rapatkan spasi, potong 200 karakter.
function safeSnippet(text: string, secrets: string[]): string {
  let out = (text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  for (const s of secrets) if (s) out = out.split(s).join('[disamarkan]')
  out = out.replace(/\bcb_[A-Za-z0-9_-]{4,}/g, '[disamarkan]').replace(/\s+/g, ' ').trim()
  return out.slice(0, 200)
}

// wakeSimular: dua langkah CLI. Pertama tahan percobaan lain selama kedua langkah berjalan (nextAllowedAt = mulai + maks(debounce, batas wake + batas exec)); di blok `finally` dikembalikan ke debounce biasa.
//   1. `simular-box wake --box <nama>`: bangunkan atau nyalakan box dan tunggu jalan. Timeout atau gagal dijalankan -> 'failed'; kode keluar 6 -> 'cooldown' (antre menunggu tempat); kode lain bukan 0 -> 'failed'.
//   2. `simular-box exec --box <nama> --sh <perintah>`: jalankan perintah mulai-worker. Tidak diulang. Bukan 0 -> 'failed'; 0 -> 'started'.
// Pesan galat dari stderr lewat safeSnippet (rahasia disamarkan).
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
async function wakeSimular(ctx: Ctx, cfg: SimularConfig): Promise<WakeResult> {
  const host: WakeHost = 'simular'
  const startedAt = ctx.now()
  // Dua langkah CLI bisa lebih lama dari jeda debounce: tahan percobaan lain selama masih berjalan, lalu kembalikan ke
  // debounce biasa (paling banyak satu percobaan per WAKE_DEBOUNCE_MS sejak mulai).
  ctx.state.nextAllowedAt.set(host, startedAt + Math.max(WAKE_DEBOUNCE_MS, ctx.t.simularWakeMs + ctx.t.simularExecMs))
  try {
    const env = buildSimularEnv(ctx.env, cfg.boxKey)
    const secrets = [cfg.boxKey, cfg.workerCmd]
    // Membuat potongan stderr yang aman untuk log, dengan awalan spasi; kosong bila tidak ada stderr.
    const note = (r: CliRunResult): string => {
      const s = safeSnippet(r.stderr, secrets)
      return s ? ` stderr: ${s}` : ''
    }

    // 1. Wake: bangunkan atau nyalakan box dan tunggu sampai jalan. Kode 6 = antre menunggu tempat.
    const wake = await ctx.runCli(['wake', '--box', cfg.boxName], { env, timeoutMs: ctx.t.simularWakeMs })
    if (wake.timedOut) {
      ctx.log.warn('[worker-wake] simular: wake melewati batas waktu.')
      return { host, status: 'failed', detail: 'timeout' }
    }
    if (wake.spawnError) {
      ctx.log.warn(`[worker-wake] simular: CLI tidak bisa dijalankan (${wake.spawnError}).`)
      return { host, status: 'failed', detail: `spawn_${wake.spawnError}` }
    }
    if (wake.exitCode === 6) {
      ctx.log.info('[worker-wake] simular: queued, box antre menunggu tempat; tugas dikerjakan worker Railway.')
      return { host, status: 'cooldown', detail: 'queued' }
    }
    if (wake.exitCode !== 0) {
      ctx.log.warn(`[worker-wake] simular: wake gagal (kode ${wake.exitCode}).${note(wake)}`)
      return { host, status: 'failed', detail: `wake_exit_${wake.exitCode}` }
    }

    // 2. Exec: jalankan perintah mulai-worker. Tidak diulang; start-singgah.sh memakai kunci berkas sehingga ulangan
    // dari tugas berikutnya tidak menggandakan worker.
    const exec = await ctx.runCli(['exec', '--box', cfg.boxName, '--sh', cfg.workerCmd], { env, timeoutMs: ctx.t.simularExecMs })
    if (exec.timedOut) {
      ctx.log.warn('[worker-wake] simular: exec melewati batas waktu.')
      return { host, status: 'failed', detail: 'timeout' }
    }
    if (exec.spawnError) {
      ctx.log.warn(`[worker-wake] simular: CLI tidak bisa dijalankan (${exec.spawnError}).`)
      return { host, status: 'failed', detail: `spawn_${exec.spawnError}` }
    }
    if (exec.exitCode !== 0) {
      ctx.log.warn(`[worker-wake] simular: perintah worker selesai dengan kode ${exec.exitCode}.${note(exec)}`)
      return { host, status: 'failed', detail: `exit_${exec.exitCode}` }
    }
    ctx.log.info('[worker-wake] simular: box dibangunkan dan perintah worker dijalankan.')
    return { host, status: 'started' }
  // `finally` selalu jalan (sukses, gagal, atau galat): tetapkan jeda berikutnya = maks(mulai + debounce biasa, sekarang), mengakhiri penahanan lama dari awal fungsi.
  } finally {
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
  const results: WakeResult[] = []
  try {
    const env = deps.env ?? process.env
    if (!deps.env && isTestRuntime()) return results
    const ctx: Ctx = {
      fetchFn: deps.fetch ?? fetch,
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      log: deps.log ?? defaultLogger,
      state: deps.state ?? processState,
      uuid: deps.uuid ?? randomUUID,
      t: { ...DEFAULT_WAKE_TIMEOUTS, ...(deps.timeouts ?? {}) },
      env,
      runCli: deps.runCli ?? defaultSimularRunner,
    }

    // Daftar kelompok env wajib: bila sebagian terisi tetapi tidak semua, host dilewati dan satu peringatan dicatat berisi NAMA env yang kurang (bukan nilainya).
    const partial = [
      ['INSTABOX_API_KEY', 'INSTABOX_MACHINE_ID', 'INSTABOX_WORKER_CMD'],
      ['SIMULAR_BOX_KEY', 'SIMULAR_WORKER_CMD'],
    ]
    for (const names of partial) {
      const set = names.filter((n) => clean(env[n]))
      if (set.length > 0 && set.length < names.length) {
        warnOnce(ctx, `partial:${names[0]}`, `[worker-wake] env tidak lengkap, host dilewati. Kurang: ${names.filter((n) => !clean(env[n])).join(', ')}`)
      }
    }

    // Daftar host siap pakai: tiap entri berisi nama dan fungsi `run`. Simular dengan konfigurasi lengkap tetapi nama box tidak valid diberi peringatan khusus.
    const hosts: Array<{ host: WakeHost; run: () => Promise<WakeResult> | WakeResult }> = []
    const instabox = readInstaboxConfig(env)
    if (instabox) hosts.push({ host: 'instabox', run: () => wakeInstabox(ctx, instabox) })
    const simular = readSimularConfig(env)
    if (simular) hosts.push({ host: 'simular', run: () => wakeSimular(ctx, simular) })
    else if (clean(env.SIMULAR_BOX_KEY) && clean(env.SIMULAR_WORKER_CMD)) {
      warnOnce(ctx, 'simular-box-name', '[worker-wake] SIMULAR_BOX_NAME tidak valid (diawali "-" atau memuat spasi), host simular dilewati.')
    }

    for (const { host, run } of hosts) {
      const t = ctx.now()
      const next = ctx.state.nextAllowedAt.get(host) ?? 0
      if (t < next) {
        results.push({ host, status: 'debounced' })
        continue
      }
      // Dicatat sebelum jaringan dipanggil: tugas yang masuk bersamaan tidak memicu panggilan kedua.
      ctx.state.nextAllowedAt.set(host, t + WAKE_DEBOUNCE_MS)
      try {
        results.push(await run())
      } catch (e) {
        const name = (e as { name?: string } | null)?.name
        const detail = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error'
        ctx.log.warn(`[worker-wake] ${host}: gagal (${detail}).`)
        results.push({ host, status: 'failed', detail })
      }
    }
  } catch {
    // Pembangun ini tidak boleh mengganggu pemanggilnya, apa pun yang terjadi.
  }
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
  try {
    void wakeWorkerHosts(deps).catch(() => undefined)
  } catch {
    // ditelan: lihat catatan di atas
  }
}
