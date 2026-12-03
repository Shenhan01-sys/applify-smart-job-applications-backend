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
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { isTestRuntime } from './notifications-switch.js'

export type WakeHost = 'instabox' | 'simular'

export type WakeStatus = 'started' | 'debounced' | 'cooldown' | 'failed'

export interface WakeResult {
  host: WakeHost
  status: WakeStatus
  /** Kode galat atau keterangan singkat; tidak pernah berisi kunci. */
  detail?: string
  retryAfterSeconds?: number
}

export interface WakeLogger {
  info(message: string): void
  warn(message: string): void
}

export interface WakeState {
  /** Waktu paling awal (ms epoch) percobaan berikutnya per host. */
  nextAllowedAt: Map<WakeHost, number>
  /** Peringatan konfigurasi yang sudah dicatat, supaya tidak berulang di setiap tugas. */
  warned: Set<string>
}

export function createWakeState(): WakeState {
  return { nextAllowedAt: new Map(), warned: new Set() }
}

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

export const WAKE_DEBOUNCE_MS = 60_000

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
export type CliRunner = (args: string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<CliRunResult>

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

export const INSTABOX_BASE_URL = 'https://api.instabox.sh'

export interface InstaboxConfig {
  apiKey: string
  machineId: string
  workerCmd: string
}

export interface SimularConfig {
  /** Kunci pribadi (`cb_...`). Hanya dikirim sebagai env `BOX_TOKEN` anak proses. */
  boxKey: string
  workerCmd: string
  /** Nama atau id box untuk `--box`. Bawaan `main`. */
  boxName: string
}

export const SIMULAR_DEFAULT_BOX_NAME = 'main'

type Env = Record<string, string | undefined>

const clean = (v: string | undefined): string => (v ?? '').trim()

/** Konfigurasi InstaBox, atau null bila salah satu dari tiga env kosong. */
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
  const boxKey = clean(env.SIMULAR_BOX_KEY)
  const workerCmd = clean(env.SIMULAR_WORKER_CMD)
  if (!boxKey || !workerCmd) return null
  const boxName = clean(env.SIMULAR_BOX_NAME) || SIMULAR_DEFAULT_BOX_NAME
  if (boxName.startsWith('-') || /\s/.test(boxName)) return null
  return { boxKey, workerCmd, boxName }
}

const defaultLogger: WakeLogger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
}

/** Satu keadaan untuk seluruh proses backend: debounce harus bertahan antar-tugas. */
const processState = createWakeState()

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

function warnOnce(ctx: Ctx, key: string, message: string): void {
  if (ctx.state.warned.has(key)) return
  ctx.state.warned.add(key)
  ctx.log.warn(message)
}

interface ApiError {
  status: number
  code: string
  retryAfterSeconds?: number
}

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

function cooldownResult(ctx: Ctx, host: WakeHost, err: ApiError): WakeResult {
  const waitMs = Math.max(WAKE_DEBOUNCE_MS, (err.retryAfterSeconds ?? 0) * 1000)
  ctx.state.nextAllowedAt.set(host, ctx.now() + waitMs)
  ctx.log.info(
    `[worker-wake] ${host}: machine_cooldown${err.retryAfterSeconds ? `, coba lagi paling cepat ${err.retryAfterSeconds} detik lagi` : ''}; ` +
      'tugas dikerjakan worker Railway.',
  )
  return { host, status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: err.retryAfterSeconds }
}

// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
async function wakeInstabox(ctx: Ctx, cfg: InstaboxConfig): Promise<WakeResult> {
  const host: WakeHost = 'instabox'
  const id = encodeURIComponent(cfg.machineId)
  const auth = { 'X-API-Key': cfg.apiKey }

  // 1. Resume. Mesin yang sudah jalan menjawab operasi yang sudah `succeeded`, jadi aman dipanggil berulang.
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
export function resolveSimularLauncher(): string {
  return createRequire(import.meta.url).resolve('@simular-ai/box/bin/simular-box.js')
}

/**
 * Penjalan CLI bawaan: `execFile` tanpa shell, `process.execPath` + pembungkus paket. Tidak pernah menolak (reject);
 * semua kegagalan menjadi `CliRunResult`. Argumen tidak pernah memuat kunci (kunci hanya di `opts.env`).
 */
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
function safeSnippet(text: string, secrets: string[]): string {
  let out = (text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  for (const s of secrets) if (s) out = out.split(s).join('[disamarkan]')
  out = out.replace(/\bcb_[A-Za-z0-9_-]{4,}/g, '[disamarkan]').replace(/\s+/g, ' ').trim()
  return out.slice(0, 200)
}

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
  } finally {
    ctx.state.nextAllowedAt.set(host, Math.max(startedAt + WAKE_DEBOUNCE_MS, ctx.now()))
  }
}

/**
 * Bangunkan semua host yang konfigurasinya lengkap. Tidak pernah melempar: tiap host dibungkus try/catch dan galatnya
 * menjadi hasil `failed`. Mengembalikan satu hasil per host yang dikonfigurasi (hasil kosong = env tidak ada).
 */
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
// STATUS REQ-054: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/worker-wake.test.ts) | E2E BELUM
export function triggerWorkerWake(deps: WakeDeps = {}): void {
  try {
    void wakeWorkerHosts(deps).catch(() => undefined)
  } catch {
    // ditelan: lihat catatan di atas
  }
}
