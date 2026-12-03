import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeDb } from './helpers/fakeDb.js'
import { approvalRoutes } from '../api/routes/approval.js'
import { QueueService } from '../services/queue.service.js'
import {
  WAKE_DEBOUNCE_MS,
  buildSimularEnv,
  createWakeState,
  defaultSimularRunner,
  readInstaboxConfig,
  readSimularConfig,
  resolveSimularLauncher,
  triggerWorkerWake,
  wakeWorkerHosts,
  type CliRunResult,
  type CliRunner,
  type WakeDeps,
} from '../services/worker-wake.js'

/**
 * REQ-054: backend membangunkan host worker tambahan (InstaBox) setelah tugas worker masuk antrean.
 * Semua panggilan jaringan di sini memakai fetch tiruan dan penjalan CLI tiruan; tidak ada InstaBox atau Simular sungguhan yang dipanggil.
 */

const KEY = 'ibk_RAHASIA_UJI_123'
const MACHINE = 'm_abcdefghijklmnopqrstuvwxyz'
const CMD = 'bash /opt/applify/worker/deploy/start-singgah.sh'
const ENV = { INSTABOX_API_KEY: KEY, INSTABOX_MACHINE_ID: MACHINE, INSTABOX_WORKER_CMD: CMD }

type Call = { url: string; method: string; headers: Record<string, string>; body: any; signal?: AbortSignal | null }
type Reply = { status: number; body?: unknown; headers?: Record<string, string>; throws?: unknown; raw?: string }

/** Fetch tiruan: jawaban diambil berurutan per "METHOD /path" (tanpa query). */
function fakeFetch(script: Record<string, Reply[]>) {
  const calls: Call[] = []
  const queues = new Map(Object.entries(script).map(([k, v]) => [k, [...v]]))
  const fn = (async (input: any, init: any = {}) => {
    const url = String(input)
    const path = new URL(url).pathname
    const method = String(init.method ?? 'GET')
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v)
    calls.push({ url, method, headers, body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal })
    const q = queues.get(`${method} ${path}`)
    const reply = q?.length ? (q.length > 1 ? q.shift()! : q[0]) : undefined
    if (!reply) throw new Error(`fetch tiruan: tidak ada jawaban untuk ${method} ${path}`)
    if (reply.throws) throw reply.throws
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },
    })
  }) as unknown as typeof fetch
  return { fn, calls }
}

function harness(over: Partial<WakeDeps> = {}) {
  const logs: string[] = []
  let t = 1_000_000
  const sleeps: number[] = []
  const deps: WakeDeps = {
    env: { ...ENV },
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    state: createWakeState(),
    uuid: () => 'uuid-uji-1',
    timeouts: { execRetryDelayMs: 1 },
    ...over,
  }
  return { deps, logs, sleeps, advance: (ms: number) => (t += ms) }
}

const R = `POST /v1/machines/${MACHINE}/resume`
const X = `POST /v1/machines/${MACHINE}/exec`
const OP = (id: string) => `GET /v1/operations/${id}`
const OK_OP = { id: 'op_1', machineId: MACHINE, type: 'resume', state: 'succeeded' }
const EXEC_OK = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }

test('readInstaboxConfig dan readSimularConfig: harus lengkap, selain itu null', () => {
  assert.deepEqual(readInstaboxConfig(ENV), { apiKey: KEY, machineId: MACHINE, workerCmd: CMD })
  assert.equal(readInstaboxConfig({ ...ENV, INSTABOX_MACHINE_ID: '  ' }), null)
  assert.equal(readInstaboxConfig({}), null)
  assert.deepEqual(readSimularConfig({ SIMULAR_BOX_KEY: 'cb_x', SIMULAR_WORKER_CMD: 'run' }), { boxKey: 'cb_x', workerCmd: 'run', boxName: 'main' })
  assert.equal(readSimularConfig({ SIMULAR_BOX_KEY: 'cb_x' }), null)
  assert.equal(readSimularConfig({ SIMULAR_WORKER_CMD: 'run' }), null)
})

test('readSimularConfig: SIMULAR_BOX_NAME opsional (bawaan main); nama berawalan "-" atau berspasi ditolak', () => {
  const base = { SIMULAR_BOX_KEY: 'cb_x', SIMULAR_WORKER_CMD: 'run' }
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: ' kotak-2 ' })?.boxName, 'kotak-2')
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: '   ' })?.boxName, 'main')
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: '--help' }), null)
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: 'a b' }), null)
})

test('env kosong: tidak melakukan apa-apa (tanpa fetch, tanpa log)', async () => {
  const f = fakeFetch({})
  const h = harness({ env: {}, fetch: f.fn })
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])
  assert.equal(f.calls.length, 0)
  assert.deepEqual(h.logs, [])
})

test('env InstaBox tidak lengkap: tidak ada panggilan, satu peringatan menyebut nama variabel yang kurang (sekali saja)', async () => {
  const f = fakeFetch({})
  const h = harness({ env: { INSTABOX_API_KEY: KEY, INSTABOX_WORKER_CMD: CMD }, fetch: f.fn })
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])
  assert.equal(f.calls.length, 0)
  assert.equal(h.logs.length, 1)
  assert.match(h.logs[0], /INSTABOX_MACHINE_ID/)
  assert.doesNotMatch(h.logs[0], new RegExp(KEY))
})

test('InstaBox: resume lalu exec, dengan X-API-Key, Idempotency-Key di resume, dan perintah dari env', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })
  const h = harness({ fetch: f.fn })
  const res = await wakeWorkerHosts(h.deps)

  assert.deepEqual(res, [{ host: 'instabox', status: 'started' }])
  assert.equal(f.calls.length, 2)
  const [resume, exec] = f.calls
  assert.equal(resume.url, `https://api.instabox.sh/v1/machines/${MACHINE}/resume`)
  assert.equal(resume.method, 'POST')
  assert.equal(resume.headers['x-api-key'], KEY)
  assert.equal(resume.headers['idempotency-key'], 'uuid-uji-1')
  assert.equal(exec.url, `https://api.instabox.sh/v1/machines/${MACHINE}/exec`)
  assert.equal(exec.headers['x-api-key'], KEY)
  assert.equal(exec.headers['idempotency-key'], undefined, 'exec tidak idempoten dan tidak memakai Idempotency-Key')
  assert.equal(exec.body.cmd, CMD)
  assert.ok(Number.isInteger(exec.body.timeoutSeconds) && exec.body.timeoutSeconds >= 1)
  assert.ok(resume.signal && exec.signal, 'tiap permintaan memakai batas waktu')
})

test('InstaBox: operasi resume yang belum selesai ditunggu (GET operations) sebelum exec', async () => {
  const order: string[] = []
  const f = fakeFetch({
    [R]: [{ status: 202, body: { id: 'op_9', state: 'queued' } }],
    [OP('op_9')]: [{ status: 200, body: { id: 'op_9', state: 'running' } }, { status: 200, body: { id: 'op_9', state: 'succeeded' } }],
    [X]: [{ status: 200, body: EXEC_OK }],
  })
  const wrapped = (async (u: any, i: any) => {
    order.push(`${i?.method ?? 'GET'} ${new URL(String(u)).pathname.split('/').slice(-1)[0]}`)
    return f.fn(u, i)
  }) as typeof fetch
  const h = harness({ fetch: wrapped })
  const res = await wakeWorkerHosts(h.deps)
  assert.equal(res[0].status, 'started')
  assert.deepEqual(order, ['POST resume', 'GET op_9', 'GET op_9', 'POST exec'])
  assert.match(f.calls[1].url, /\/v1\/operations\/op_9\?wait=\d+s$/)
})

test('InstaBox: operasi resume yang gagal tidak lanjut ke exec', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: { id: 'op_2', state: 'failed', error: { code: 'no_capacity' } } }] })
  const h = harness({ fetch: f.fn })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'instabox', status: 'failed', detail: 'no_capacity' }])
  assert.equal(f.calls.length, 1)
})

test('InstaBox: 409 machine_cooldown di resume dicatat dan dikembalikan, tanpa exec, jeda berikutnya mengikuti retryAfterSeconds', async () => {
  const f = fakeFetch({
    [R]: [{ status: 409, body: { error: { code: 'machine_cooldown', message: 'x', retryable: true, retryAfterSeconds: 600 } } }],
  })
  const h = harness({ fetch: f.fn })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'instabox', status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: 600 }])
  assert.equal(f.calls.length, 1)
  assert.ok(h.logs.some((l) => /machine_cooldown/.test(l) && /Railway/.test(l)))

  // 5 menit kemudian masih di dalam cooldown: tidak ada panggilan.
  h.advance(300_000)
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'debounced' }])
  assert.equal(f.calls.length, 1)
  // Sesudah 600 detik percobaan berikutnya jalan lagi.
  h.advance(300_001)
  await wakeWorkerHosts(h.deps)
  assert.equal(f.calls.length, 2)
})

test('InstaBox: 409 machine_cooldown dari header Retry-After juga dipakai, dan 409 di exec ditangani sama', async () => {
  const f = fakeFetch({
    [R]: [{ status: 202, body: OK_OP }],
    [X]: [{ status: 409, headers: { 'retry-after': '120' }, body: { error: { code: 'machine_cooldown' } } }],
  })
  const h = harness({ fetch: f.fn })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'instabox', status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: 120 }])
})

test('InstaBox: exec ditolak 409 machine_not_running diulang beberapa kali dengan jeda, lalu berhasil', async () => {
  const f = fakeFetch({
    [R]: [{ status: 202, body: OK_OP }],
    [X]: [
      { status: 409, body: { error: { code: 'machine_not_running' } } },
      { status: 200, body: EXEC_OK },
    ],
  })
  const h = harness({ fetch: f.fn })
  const res = await wakeWorkerHosts(h.deps)
  assert.equal(res[0].status, 'started')
  assert.equal(f.calls.filter((c) => c.url.endsWith('/exec')).length, 2)
  assert.equal(h.sleeps.length, 1)
})

test('InstaBox: exec yang selesai dengan kode bukan 0 dicatat sebagai gagal', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: { ...EXEC_OK, exitCode: 127 } }] })
  const h = harness({ fetch: f.fn })
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'failed', detail: 'exit_127' }])
})

test('InstaBox: resume 401 gagal dengan kode dan tanpa exec; badan bukan JSON tidak melempar', async () => {
  const f = fakeFetch({ [R]: [{ status: 401, body: { error: { code: 'invalid_key' } } }] })
  const h = harness({ fetch: f.fn })
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'failed', detail: 'invalid_key' }])
  assert.equal(f.calls.length, 1)

  const f2 = fakeFetch({ [R]: [{ status: 502, raw: '<html>bad gateway</html>' }] })
  const h2 = harness({ fetch: f2.fn })
  assert.deepEqual(await wakeWorkerHosts(h2.deps), [{ host: 'instabox', status: 'failed', detail: 'http_502' }])
})

test('debounce: paling banyak satu percobaan per host per 60 detik, lalu jalan lagi', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })
  const h = harness({ fetch: f.fn })
  assert.equal((await wakeWorkerHosts(h.deps))[0].status, 'started')
  h.advance(WAKE_DEBOUNCE_MS - 1)
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'debounced' }])
  assert.equal(f.calls.length, 2)
  h.advance(1)
  assert.equal((await wakeWorkerHosts(h.deps))[0].status, 'started')
  assert.equal(f.calls.length, 4)
})

test('debounce: dua tugas yang masuk bersamaan hanya memicu satu rangkaian panggilan', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })
  const h = harness({ fetch: f.fn })
  const [a, b] = await Promise.all([wakeWorkerHosts(h.deps), wakeWorkerHosts(h.deps)])
  assert.equal([a[0].status, b[0].status].filter((s) => s === 'started').length, 1)
  assert.equal([a[0].status, b[0].status].filter((s) => s === 'debounced').length, 1)
  assert.equal(f.calls.length, 2)
})

test('tidak pernah melempar: fetch menolak, melempar sinkron, timeout, dan logger yang melempar', async () => {
  const boom: any = async () => {
    throw new Error('ECONNRESET rahasia ' + KEY)
  }
  const sync: any = () => {
    throw new TypeError('sinkron')
  }
  const timeout: any = async () => {
    throw Object.assign(new Error('t'), { name: 'TimeoutError' })
  }
  for (const [fn, detail] of [[boom, 'network_error'], [sync, 'network_error'], [timeout, 'timeout']] as const) {
    const h = harness({ fetch: fn })
    const res = await wakeWorkerHosts(h.deps)
    assert.deepEqual(res, [{ host: 'instabox', status: 'failed', detail }])
    assert.ok(!h.logs.join('\n').includes(KEY), 'galat jaringan tidak boleh membocorkan kunci ke log')
  }
  const h = harness({
    fetch: boom,
    log: {
      info: () => {
        throw new Error('log rusak')
      },
      warn: () => {
        throw new Error('log rusak')
      },
    },
  })
  await assert.doesNotReject(wakeWorkerHosts(h.deps))
})

test('triggerWorkerWake: kembali seketika (undefined), tidak melempar, dan tetap bekerja di latar', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const calls: string[] = []
  const slow = (async (u: any) => {
    calls.push(String(u))
    await gate
    return new Response(JSON.stringify(OK_OP), { status: 202 })
  }) as unknown as typeof fetch
  const h = harness({ fetch: slow })
  const out = triggerWorkerWake(h.deps)
  assert.equal(out, undefined)
  assert.equal(calls.length, 1, 'resume sudah dimulai tetapi pemanggil tidak menunggunya')
  release()
  assert.doesNotThrow(() => triggerWorkerWake({ ...h.deps, fetch: (() => { throw new Error('x') }) as any, state: createWakeState() }))
  await new Promise((r) => setImmediate(r))
})

// ---- Simular: CLI `simular-box` ---------------------------------------------------------------------------------

const SKEY = 'cb_RAHASIA_SIMULAR_987654321'
const SCMD = 'bash /home/user/applify-worker/deploy/start-singgah.sh'
const SENV = { SIMULAR_BOX_KEY: SKEY, SIMULAR_WORKER_CMD: SCMD }
const OK_RUN: CliRunResult = { exitCode: 0, stderr: '', timedOut: false }

type CliCall = { args: string[]; env: Record<string, string>; timeoutMs: number }

/** Penjalan CLI tiruan: jawaban diambil berurutan; jawaban terakhir berulang. Fungsi boleh dipakai untuk jawaban dinamis. */
function fakeCli(replies: Array<CliRunResult | (() => Promise<CliRunResult>)>) {
  const calls: CliCall[] = []
  const queue = [...replies]
  const run: CliRunner = async (args, opts) => {
    calls.push({ args: [...args], env: { ...opts.env }, timeoutMs: opts.timeoutMs })
    const r = queue.length > 1 ? queue.shift()! : queue[0]
    if (!r) throw new Error('penjalan tiruan: tidak ada jawaban')
    return typeof r === 'function' ? r() : r
  }
  return { run, calls }
}

test('Simular: wake lalu exec dengan argumen yang benar, hasil started', async () => {
  const cli = fakeCli([OK_RUN, OK_RUN])
  const f = fakeFetch({})
  const h = harness({ env: { ...SENV }, fetch: f.fn, runCli: cli.run })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'simular', status: 'started' }])
  assert.equal(cli.calls.length, 2)
  assert.deepEqual(cli.calls[0].args, ['wake', '--box', 'main'])
  assert.deepEqual(cli.calls[1].args, ['exec', '--box', 'main', '--sh', SCMD])
  assert.equal(cli.calls[0].timeoutMs, 90_000)
  assert.equal(cli.calls[1].timeoutMs, 30_000)
  assert.equal(f.calls.length, 0, 'Simular tidak memakai fetch')
})

test('Simular: SIMULAR_BOX_NAME dipakai di kedua langkah', async () => {
  const cli = fakeCli([OK_RUN])
  const h = harness({ env: { ...SENV, SIMULAR_BOX_NAME: 'kotak-2' }, runCli: cli.run })
  await wakeWorkerHosts(h.deps)
  assert.deepEqual(cli.calls.map((c) => c.args.slice(0, 3)), [['wake', '--box', 'kotak-2'], ['exec', '--box', 'kotak-2']])
})

test('Simular: kunci hanya di env BOX_TOKEN, tidak pernah di argumen; env anak proses minimal', async () => {
  const cli = fakeCli([OK_RUN])
  const h = harness({
    env: { ...SENV, PATH: '/usr/bin', HOME: '/home/node', SUPABASE_SERVICE_ROLE_KEY: 'rahasia-db', INSTABOX_API_KEY: 'ibk_lain', BOX_TOKEN: 'cb_lama_dari_proses' },
    runCli: cli.run,
  })
  await wakeWorkerHosts(h.deps)
  assert.equal(cli.calls.length, 2)
  for (const c of cli.calls) {
    assert.equal(c.env.BOX_TOKEN, SKEY, 'BOX_TOKEN dari SIMULAR_BOX_KEY menang atas BOX_TOKEN yang sudah ada')
    assert.ok(!c.args.some((a) => a.includes(SKEY)), 'kunci tidak boleh ada di argumen')
    assert.deepEqual(Object.keys(c.env).sort(), ['BOX_TOKEN', 'HOME', 'PATH'])
  }
})

test('buildSimularEnv: hanya env yang diizinkan ditambah BOX_TOKEN', () => {
  const env = buildSimularEnv({ PATH: '/bin', HTTPS_PROXY: 'http://p:1', SIMULAR_BOX_KEY: 'cb_k', SIMULAR_WORKER_CMD: 'x', AWS_SECRET: 's', EMPTY: '' , LANG: ''}, 'cb_k')
  assert.deepEqual(env, { PATH: '/bin', HTTPS_PROXY: 'http://p:1', BOX_TOKEN: 'cb_k' })
})

test('Simular: wake keluar dengan kode 6 (antre) dicatat queued, exec tidak dijalankan', async () => {
  const cli = fakeCli([{ exitCode: 6, stderr: 'waiting in line', timedOut: false }])
  const h = harness({ env: { ...SENV }, runCli: cli.run })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'simular', status: 'cooldown', detail: 'queued' }])
  assert.equal(cli.calls.length, 1)
  assert.equal(cli.calls[0].args[0], 'wake')
  assert.ok(h.logs.some((l) => /queued/.test(l)))
})

test('Simular: wake gagal (kode lain, batas waktu, CLI tidak bisa jalan): exec tidak dijalankan, hasil failed', async () => {
  const cases: Array<[CliRunResult, string]> = [
    [{ exitCode: 2, stderr: 'tidak masuk', timedOut: false }, 'wake_exit_2'],
    [{ exitCode: null, stderr: '', timedOut: true }, 'timeout'],
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'ENOENT' }, 'spawn_ENOENT'],
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'launcher_not_found' }, 'spawn_launcher_not_found'],
  ]
  for (const [reply, detail] of cases) {
    const cli = fakeCli([reply])
    const h = harness({ env: { ...SENV }, runCli: cli.run })
    const res = await wakeWorkerHosts(h.deps)
    assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail }], detail)
    assert.equal(cli.calls.length, 1, `${detail}: exec tidak boleh jalan`)
  }
})

test('Simular: exec gagal (kode perintah, 255, batas waktu): hasil failed dan tidak diulang', async () => {
  const cases: Array<[CliRunResult, string]> = [
    [{ exitCode: 255, stderr: 'gagal menjalankan', timedOut: false }, 'exit_255'],
    [{ exitCode: 1, stderr: '', timedOut: false }, 'exit_1'],
    [{ exitCode: null, stderr: '', timedOut: true }, 'timeout'],
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'EACCES' }, 'spawn_EACCES'],
  ]
  for (const [reply, detail] of cases) {
    const cli = fakeCli([OK_RUN, reply])
    const h = harness({ env: { ...SENV }, runCli: cli.run })
    const res = await wakeWorkerHosts(h.deps)
    assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail }], detail)
    assert.equal(cli.calls.length, 2, `${detail}: exec dijalankan satu kali saja`)
    assert.ok(h.logs.some((l) => l.includes('[worker-wake] simular')), detail)
  }
})

test('Simular: env tidak ada atau tidak lengkap: tanpa panggilan CLI; tidak lengkap memberi satu peringatan', async () => {
  const cli = fakeCli([OK_RUN])
  const h0 = harness({ env: {}, runCli: cli.run })
  assert.deepEqual(await wakeWorkerHosts(h0.deps), [])
  const h1 = harness({ env: { SIMULAR_BOX_KEY: SKEY }, runCli: cli.run })
  assert.deepEqual(await wakeWorkerHosts(h1.deps), [])
  assert.deepEqual(await wakeWorkerHosts(h1.deps), [])
  const h2 = harness({ env: { ...SENV, SIMULAR_BOX_NAME: '--help' }, runCli: cli.run })
  assert.deepEqual(await wakeWorkerHosts(h2.deps), [])
  assert.equal(cli.calls.length, 0)
  assert.deepEqual(h0.logs, [])
  assert.equal(h1.logs.length, 1)
  assert.match(h1.logs[0], /SIMULAR_WORKER_CMD/)
  assert.equal(h2.logs.length, 1)
  assert.match(h2.logs[0], /SIMULAR_BOX_NAME/)
  assert.ok(!h1.logs.join('\n').includes(SKEY))
})

test('Simular: kunci dan perintah tidak pernah muncul di log, juga bila stderr CLI menggemakannya', async () => {
  const echo = `error: token ${SKEY} ditolak saat menjalankan ${SCMD}\n\u001b[31mmerah\u001b[0m cb_lain_yang_bocor_123`
  const replies: CliRunResult[][] = [
    [{ exitCode: 3, stderr: echo, timedOut: false }],
    [OK_RUN, { exitCode: 255, stderr: echo, timedOut: false }],
    [{ exitCode: 6, stderr: echo, timedOut: false }],
    [OK_RUN, OK_RUN],
  ]
  for (const r of replies) {
    const cli = fakeCli(r)
    const h = harness({ env: { ...SENV }, runCli: cli.run })
    await wakeWorkerHosts(h.deps)
    assert.ok(h.logs.length > 0)
    for (const line of h.logs) {
      assert.ok(!line.includes(SKEY) && !line.includes(SCMD) && !line.includes('cb_lain') && !line.includes('\u001b'), line)
      assert.ok(line.length < 400, 'stderr dipotong')
    }
  }
})

test('Simular: debounce per host; selama wake masih jalan percobaan lain ditunda, sesudahnya normal', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const cli = fakeCli([async () => (await gate, OK_RUN), OK_RUN])
  const h = harness({ env: { ...SENV }, runCli: cli.run })
  const first = wakeWorkerHosts(h.deps)
  await new Promise((r) => setImmediate(r))
  // Waktu bergerak melewati jeda debounce, tetapi CLI pertama belum selesai.
  h.advance(WAKE_DEBOUNCE_MS + 1)
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'simular', status: 'debounced' }])
  release()
  assert.deepEqual(await first, [{ host: 'simular', status: 'started' }])
  assert.equal(cli.calls.length, 2, 'hanya satu rangkaian wake+exec')
  // Rangkaian selesai lebih dari satu jeda sejak mulai: percobaan berikutnya boleh langsung.
  assert.deepEqual((await wakeWorkerHosts(h.deps)).map((r) => r.status), ['started'])
})

test('Simular: dua tugas berdekatan memicu satu rangkaian saja (debounce 60 detik)', async () => {
  const cli = fakeCli([OK_RUN])
  const h = harness({ env: { ...SENV }, runCli: cli.run })
  const r1 = await wakeWorkerHosts(h.deps)
  h.advance(WAKE_DEBOUNCE_MS - 1)
  const r2 = await wakeWorkerHosts(h.deps)
  h.advance(1)
  const r3 = await wakeWorkerHosts(h.deps)
  assert.deepEqual([r1, r2, r3].map((r) => r[0].status), ['started', 'debounced', 'started'])
  assert.equal(cli.calls.length, 4)
})

test('Simular: penjalan yang melempar tidak menjalar keluar; hasil failed', async () => {
  const h = harness({
    env: { ...SENV },
    runCli: async () => {
      throw new Error(`boom ${SKEY}`)
    },
  })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail: 'network_error' }])
  assert.ok(!h.logs.join('\n').includes(SKEY))
  assert.doesNotThrow(() => triggerWorkerWake({ ...h.deps, state: createWakeState() }))
  await new Promise((r) => setImmediate(r))
})

test('InstaBox dan Simular dikonfigurasi bersama: masing-masing punya debounce sendiri', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })
  const cli = fakeCli([OK_RUN])
  const h = harness({ env: { ...ENV, ...SENV }, fetch: f.fn, runCli: cli.run })
  const res = await wakeWorkerHosts(h.deps)
  assert.deepEqual(res.map((r) => `${r.host}:${r.status}`), ['instabox:started', 'simular:started'])
  const again = await wakeWorkerHosts(h.deps)
  assert.deepEqual(again.map((r) => `${r.host}:${r.status}`), ['instabox:debounced', 'simular:debounced'])
})

test('Simular: pembungkus CLI resmi terpasang dan terbaca dari paket @simular-ai/box', () => {
  const launcher = resolveSimularLauncher()
  assert.match(launcher.replace(/\\/g, '/'), /@simular-ai\/box\/bin\/simular-box\.js$/)
  assert.ok(existsSync(launcher))
})

test('Simular: penjalan bawaan (execFile sungguhan, binary tiruan lewat SIMULAR_BOX_BINARY): BOX_TOKEN di env, bukan di argv', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simular-uji-'))
  try {
    const out = join(dir, 'seen.txt')
    const bin = join(dir, 'simular-box-tiruan.sh')
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf 'argv=%s\\ntoken=%s\\nlain=%s\\n' "$*" "$BOX_TOKEN" "$SECRET_LAIN" > "${out}"\necho "token ${SKEY} bocor" >&2\nexit 7\n`,
    )
    chmodSync(bin, 0o755)
    const env = buildSimularEnv({ PATH: process.env.PATH, SIMULAR_BOX_BINARY: bin, SECRET_LAIN: 'jangan-ikut' }, SKEY)
    const res = await defaultSimularRunner(['exec', '--box', 'main', '--sh', 'echo hai'], { env, timeoutMs: 15_000 })
    assert.equal(res.exitCode, 7)
    assert.equal(res.timedOut, false)
    assert.equal(res.spawnError, undefined)
    const seen = readFileSync(out, 'utf8')
    assert.match(seen, /^argv=exec --box main --sh echo hai$/m)
    assert.ok(seen.includes(`token=${SKEY}`), 'BOX_TOKEN sampai ke anak proses lewat env')
    assert.match(seen, /^lain=$/m, 'env di luar daftar izin tidak ikut')
    assert.ok(!seen.split('\n')[0].includes(SKEY), 'kunci tidak ada di argv')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Simular: penjalan bawaan memetakan batas waktu dan binary yang hilang tanpa melempar', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simular-uji-'))
  try {
    const slow = join(dir, 'lambat.sh')
    writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n')
    chmodSync(slow, 0o755)
    const base = { PATH: process.env.PATH }
    const t = await defaultSimularRunner(['wake', '--box', 'main'], { env: buildSimularEnv({ ...base, SIMULAR_BOX_BINARY: slow }, SKEY), timeoutMs: 400 })
    assert.equal(t.timedOut, true)
    assert.equal(t.exitCode, null)
    const missing = await defaultSimularRunner(['wake', '--box', 'main'], {
      env: buildSimularEnv({ ...base, SIMULAR_BOX_BINARY: join(dir, 'tidak-ada') }, SKEY),
      timeoutMs: 15_000,
    })
    assert.equal(missing.timedOut, false)
    assert.equal(missing.exitCode, 1, 'pembungkus keluar dengan kode 1 bila binary tidak bisa dijalankan')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('log tidak memuat kunci, id mesin, atau perintah', async () => {
  const f = fakeFetch({ [R]: [{ status: 409, body: { error: { code: 'machine_cooldown', retryAfterSeconds: 30 } } }] })
  const h = harness({ fetch: f.fn })
  await wakeWorkerHosts(h.deps)
  const f2 = fakeFetch({ [R]: [{ status: 500, body: { error: { code: 'internal' } } }] })
  const h2 = harness({ fetch: f2.fn })
  await wakeWorkerHosts(h2.deps)
  for (const line of [...h.logs, ...h2.logs]) {
    assert.ok(!line.includes(KEY) && !line.includes(MACHINE) && !line.includes(CMD), line)
  }
})

test('dijalankan sebagai uji dengan process.env sungguhan: tidak ada panggilan keluar walau env terisi', async () => {
  const saved = { ...process.env }
  const both = { ...ENV, ...SENV }
  Object.assign(process.env, both)
  try {
    const f = fakeFetch({})
    const cli = fakeCli([OK_RUN])
    const h = harness({ fetch: f.fn, runCli: cli.run })
    delete h.deps.env
    assert.deepEqual(await wakeWorkerHosts(h.deps), [])
    assert.equal(f.calls.length, 0)
    assert.equal(cli.calls.length, 0, 'CLI Simular juga tidak dijalankan')
  } finally {
    for (const k of Object.keys(both)) {
      if (k in saved) process.env[k] = saved[k]
      else delete process.env[k]
    }
  }
})

// ---- QueueService: kapan membangunkan --------------------------------------------------------------------------

const FUTURE = '2999-01-01T00:00:00.000Z'
const approvedRow = (over: Record<string, any> = {}) => ({
  id: 'ap1',
  user_id: 'u1',
  job_id: 'j1',
  application_id: 'app1',
  status: 'approved',
  expires_at: FUTURE,
  apply_channel: 'worker',
  ...over,
})

test('QueueService: membangunkan sekali setelah job apply worker masuk antrean, tidak untuk kanal ekstensi', async () => {
  let wakes = 0
  const db = new FakeDb({ approval_requests: [approvedRow(), approvedRow({ id: 'ap2', apply_channel: 'extension' })] })
  const q = new QueueService(db as any, null, () => void wakes++)
  await q.addApprovedApplyJob('u1', 'ap1')
  assert.equal(wakes, 1)
  await q.addApprovedExtensionApplyJob('u1', 'ap2')
  assert.equal(wakes, 1, 'extension_apply diklaim ekstensi, bukan host worker')
})

test('QueueService: tidak membangunkan bila insert gagal atau persetujuan ditolak', async () => {
  let wakes = 0
  const db = new FakeDb({ approval_requests: [approvedRow()] })
  db.failOn('automation_queue', 'insert', 'db mati')
  const q = new QueueService(db as any, null, () => void wakes++)
  await assert.rejects(q.addApprovedApplyJob('u1', 'ap1'))
  await assert.rejects(q.addApprovedApplyJob('u1', 'tidak-ada'))
  assert.equal(wakes, 0)
})

test('QueueService: job search, apply, email_apply membangunkan; company_insight dan extension_apply tidak', async () => {
  let wakes = 0
  const db = new FakeDb({})
  const q = new QueueService(db as any, null, () => void wakes++)
  await q.addScanJob('u1', { keywords: 'data' })
  assert.equal(wakes, 1)
  await q.addApplyJob('u1', { job_id: 'j1' })
  assert.equal(wakes, 2)
  await q.addGenericJob('u1', 'company_insight', { all: true })
  assert.equal(wakes, 2)
})

test('QueueService: pemicu yang melempar tidak menggagalkan enqueue (baris tetap dibuat dan id dikembalikan)', async () => {
  const db = new FakeDb({ approval_requests: [approvedRow()] })
  const q = new QueueService(db as any, null, () => {
    throw new Error('wake rusak')
  })
  const queued = await q.addApprovedApplyJob('u1', 'ap1')
  assert.ok(queued.id)
  assert.equal(db.rows('automation_queue').length, 1)
})

// ---- Rute persetujuan -------------------------------------------------------------------------------------------

const U1 = '11111111-1111-4111-8111-111111111111'
const J1 = '22222222-2222-4222-8222-222222222222'
const APR = '33333333-3333-4333-8333-333333333333'

async function approvalApp(queue: QueueService, db: FakeDb) {
  const app = Fastify({ logger: false })
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: U1, email: 'uji@example.id' }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue, guard: { checkActionRateLimit: async () => {} } })
  return app
}

const seedApproval = () =>
  new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Uji', external_url: 'https://boards.greenhouse.io/acme/jobs/1', visibility: 'public' }],
    approval_requests: [
      { id: APR, user_id: U1, job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', status: 'pending', expires_at: new Date(Date.now() + 60_000).toISOString() },
    ],
  })

test('POST /approve: antrean dibuat, host dibangunkan, dan balasan normal walau pemicu melempar', async () => {
  const db = seedApproval()
  let wakes = 0
  const queue = new QueueService(db as any, null, () => {
    wakes++
    throw new Error('wake rusak')
  })
  const app = await approvalApp(queue, db)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().apply_channel, 'worker')
  assert.ok(res.json().queue_job_id)
  assert.equal(wakes, 1)
  assert.equal(db.rows('automation_queue').length, 1)
  await app.close()
})

test('POST /approve: balasan normal dan cepat walau InstaBox macet (fetch tidak pernah selesai) atau menolak', async () => {
  for (const mode of ['hang', 'reject'] as const) {
    const db = seedApproval()
    const state = createWakeState()
    const fetchFn = (mode === 'hang' ? () => new Promise<Response>(() => undefined) : async () => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch
    const queue = new QueueService(db as any, null, () => triggerWorkerWake({ env: { ...ENV }, fetch: fetchFn, state, log: { info: () => undefined, warn: () => undefined } }))
    const app = await approvalApp(queue, db)
    const started = Date.now()
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })
    assert.equal(res.statusCode, 200, `${mode}: ${res.body}`)
    assert.ok(res.json().queue_job_id)
    assert.ok(Date.now() - started < 2000, `${mode}: balasan tidak boleh menunggu InstaBox`)
    assert.equal(db.tables.approval_requests.find((r) => r.id === APR)?.status, 'approved')
    await app.close()
  }
})

test('POST /approve: tanpa env host tambahan (bawaan), balasan sama dan tidak ada panggilan keluar', async () => {
  const db = seedApproval()
  const queue = new QueueService(db as any, null)
  const app = await approvalApp(queue, db)
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })
  assert.equal(res.statusCode, 200, res.body)
  await app.close()
})
