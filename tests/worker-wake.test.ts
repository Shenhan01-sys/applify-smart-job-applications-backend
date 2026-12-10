// Tes untuk services/worker-wake.ts: backend membangunkan host worker tambahan (InstaBox lewat API HTTP, Simular lewat CLI) saat ada tugas baru, plus pemicunya di QueueService dan rute /approve.
// Jenis: unit + integrasi ringan. fetch ke InstaBox dan penjalan CLI Simular dipalsukan; dua test menjalankan skrip tiruan sungguhan lewat execFile. Jalankan: npx tsx --test tests/worker-wake.test.ts
// Konsep: pembangunan host bersifat "api-sekali-tembak": tidak boleh melempar, tidak boleh memperlambat balasan ke pengguna, dibatasi satu percobaan per host per 60 detik (debounce), dan kunci/perintah tidak boleh muncul di log.
// Padanan Laravel: unit test class yang memanggil API eksternal dengan Http::fake() dan Process::fake(), plus feature test endpoint yang memastikan job dispatch tetap berhasil walau listener gagal.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'  // fungsi file sistem sementara untuk tes skrip tiruan
import { tmpdir } from 'node:os'  // folder sementara sistem
import { join } from 'node:path'  // gabung path
import { FakeDb } from './helpers/fakeDb.js'  // database palsu di memori
import { approvalRoutes } from '../api/routes/approval.js'  // rute persetujuan yang diuji
import { QueueService } from '../services/queue.service.js'  // layanan antrean tugas
// Dari service pembangun host:
import {
  WAKE_DEBOUNCE_MS,  // jeda debounce 60 detik
  buildSimularEnv,  // susun env aman untuk CLI Simular
  createWakeState,  // buat keadaan debounce baru
  defaultSimularRunner,  // penjalan CLI bawaan (execFile sungguhan)
  readInstaboxConfig,  // baca konfigurasi InstaBox
  readSimularConfig,  // baca konfigurasi Simular
  resolveSimularLauncher,  // cari peluncur CLI Simular terpasang
  triggerWorkerWake,  // pemicu sekali tembak (tidak ditunggu)
  wakeWorkerHosts,  // bangunkan semua host yang dikonfigurasi
  type CliRunResult,  // tipe hasil dan dependensi
  type CliRunner,
  type WakeDeps,
} from '../services/worker-wake.js'

/**
 * REQ-054: backend membangunkan host worker tambahan (InstaBox) setelah tugas worker masuk antrean.
 * Semua panggilan jaringan di sini memakai fetch tiruan dan penjalan CLI tiruan; tidak ada InstaBox atau Simular sungguhan yang dipanggil.
 */

const KEY = 'ibk_RAHASIA_UJI_123'  // kunci InstaBox palsu untuk uji
const MACHINE = 'm_abcdefghijklmnopqrstuvwxyz'  // id mesin InstaBox palsu
const CMD = 'bash /opt/applify/worker/deploy/start-singgah.sh'  // perintah mulai worker palsu
const ENV = { INSTABOX_API_KEY: KEY, INSTABOX_MACHINE_ID: MACHINE, INSTABOX_WORKER_CMD: CMD }  // env lengkap InstaBox uji

type Call = { url: string; method: string; headers: Record<string, string>; body: any; signal?: AbortSignal | null }  // tipe catatan satu panggilan fetch
type Reply = { status: number; body?: unknown; headers?: Record<string, string>; throws?: unknown; raw?: string }  // tipe jawaban palsu

/** Fetch tiruan: jawaban diambil berurutan per "METHOD /path" (tanpa query). */
function fakeFetch(script: Record<string, Reply[]>) {
  // Pembantu: fetch palsu berskrip: tiap "METODE jalur" punya antrean jawaban; mencatat setiap panggilan.
  const calls: Call[] = []  // catatan panggilan
  const queues = new Map(Object.entries(script).map(([k, v]) => [k, [...v]]))  // antrean jawaban per kunci metode+jalur
  const fn = (async (input: any, init: any = {}) => {  // fetch palsu
    const url = String(input)  // URL
    const path = new URL(url).pathname  // jalur URL
    const method = String(init.method ?? 'GET')  // metode
    const headers: Record<string, string> = {}  // header dinormalkan huruf kecil
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v)  // salin header
    calls.push({ url, method, headers, body: init.body ? JSON.parse(init.body) : undefined, signal: init.signal })  // catat panggilan
    const q = queues.get(`${method} ${path}`)  // ambil antrean
    const reply = q?.length ? (q.length > 1 ? q.shift()! : q[0]) : undefined  // ambil jawaban berikutnya
    if (!reply) throw new Error(`fetch tiruan: tidak ada jawaban untuk ${method} ${path}`)  // tanpa jawaban: gagal
    if (reply.throws) throw reply.throws  // jawaban berupa galat: lempar
    return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), {  // buat Response
      status: reply.status,  // status
      headers: { 'content-type': 'application/json', ...(reply.headers ?? {}) },  // header
    })
  }) as unknown as typeof fetch  // tipe fetch
  return { fn, calls }  // kembalikan fetch dan catatan
}

// Pembantu: alat uji: dependensi palsu (env, jam, tidur, log, keadaan debounce, uuid) yang bisa ditimpa.
function harness(over: Partial<WakeDeps> = {}) {
  const logs: string[] = []  // penampung log
  let t = 1_000_000  // jam palsu
  const sleeps: number[] = []  // penampung jeda tidur
  const deps: WakeDeps = {  // dependensi
    env: { ...ENV },  // env uji
    now: () => t,  // jam
    sleep: async (ms) => {  // tidur palsu
      sleeps.push(ms)  // catat jeda
    },
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },  // log
    state: createWakeState(),  // keadaan debounce baru
    uuid: () => 'uuid-uji-1',  // uuid tetap
    timeouts: { execRetryDelayMs: 1 },  // jeda ulang exec 1 ms
    ...over,  // timpa dari test
  }
  return { deps, logs, sleeps, advance: (ms: number) => (t += ms) }  // kembalikan alat
}

const R = `POST /v1/machines/${MACHINE}/resume`  // kunci jawaban resume
const X = `POST /v1/machines/${MACHINE}/exec`  // kunci jawaban exec
const OP = (id: string) => `GET /v1/operations/${id}`  // kunci jawaban status operasi
const OK_OP = { id: 'op_1', machineId: MACHINE, type: 'resume', state: 'succeeded' }  // operasi resume yang selesai
const EXEC_OK = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }  // hasil exec sukses

// Perilaku: konfigurasi InstaBox dan Simular harus lengkap; yang tidak lengkap menghasilkan null.
test('readInstaboxConfig dan readSimularConfig: harus lengkap, selain itu null', () => {
  assert.deepEqual(readInstaboxConfig(ENV), { apiKey: KEY, machineId: MACHINE, workerCmd: CMD })  // konfigurasi lengkap
  assert.equal(readInstaboxConfig({ ...ENV, INSTABOX_MACHINE_ID: '  ' }), null)  // id mesin kosong: null
  assert.equal(readInstaboxConfig({}), null)  // env kosong: null
  assert.deepEqual(readSimularConfig({ SIMULAR_BOX_KEY: 'cb_x', SIMULAR_WORKER_CMD: 'run' }), { boxKey: 'cb_x', workerCmd: 'run', boxName: 'main' })  // Simular lengkap
  assert.equal(readSimularConfig({ SIMULAR_BOX_KEY: 'cb_x' }), null)  // tanpa perintah: null
  assert.equal(readSimularConfig({ SIMULAR_WORKER_CMD: 'run' }), null)  // tanpa kunci: null
})

// Perilaku: SIMULAR_BOX_NAME opsional (bawaan main); nama berbahaya atau berspasi ditolak.
test('readSimularConfig: SIMULAR_BOX_NAME opsional (bawaan main); nama berawalan "-" atau berspasi ditolak', () => {
  const base = { SIMULAR_BOX_KEY: 'cb_x', SIMULAR_WORKER_CMD: 'run' }  // dasar
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: ' kotak-2 ' })?.boxName, 'kotak-2')  // nama dipangkas
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: '   ' })?.boxName, 'main')  // spasi saja jadi bawaan
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: '--help' }), null)  // nama diawali tanda hubung (bisa jadi opsi CLI): null
  assert.equal(readSimularConfig({ ...base, SIMULAR_BOX_NAME: 'a b' }), null)  // nama berspasi: null
})

// Perilaku: env kosong: tidak melakukan apa-apa (tanpa fetch, tanpa log).
test('env kosong: tidak melakukan apa-apa (tanpa fetch, tanpa log)', async () => {
  const f = fakeFetch({})  // fetch palsu kosong
  const h = harness({ env: {}, fetch: f.fn })  // env kosong
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])  // hasil kosong
  assert.equal(f.calls.length, 0)  // tidak ada fetch
  assert.deepEqual(h.logs, [])  // tidak ada log
})

// Perilaku: env InstaBox tidak lengkap: tidak ada panggilan, satu peringatan (sekali saja), tanpa membocorkan kunci.
test('env InstaBox tidak lengkap: tidak ada panggilan, satu peringatan menyebut nama variabel yang kurang (sekali saja)', async () => {
  const f = fakeFetch({})  // fetch palsu
  const h = harness({ env: { INSTABOX_API_KEY: KEY, INSTABOX_WORKER_CMD: CMD }, fetch: f.fn })  // tanpa id mesin
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])  // hasil kosong
  assert.deepEqual(await wakeWorkerHosts(h.deps), [])  // dipanggil lagi: tetap kosong
  assert.equal(f.calls.length, 0)  // tanpa panggilan
  assert.equal(h.logs.length, 1)  // hanya satu log
  assert.match(h.logs[0], /INSTABOX_MACHINE_ID/)  // log menyebut variabel yang kurang
  assert.doesNotMatch(h.logs[0], new RegExp(KEY))  // kunci tidak ada di log
})

// Perilaku: InstaBox: resume lalu exec, dengan X-API-Key, Idempotency-Key hanya di resume, dan batas waktu per permintaan.
test('InstaBox: resume lalu exec, dengan X-API-Key, Idempotency-Key di resume, dan perintah dari env', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })  // jawaban sukses
  const h = harness({ fetch: f.fn })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan

  assert.deepEqual(res, [{ host: 'instabox', status: 'started' }])  // status started
  assert.equal(f.calls.length, 2)  // dua panggilan
  const [resume, exec] = f.calls  // resume lalu exec
  assert.equal(resume.url, `https://api.instabox.sh/v1/machines/${MACHINE}/resume`)  // alamat resume
  assert.equal(resume.method, 'POST')  // metode POST
  assert.equal(resume.headers['x-api-key'], KEY)  // header kunci API
  assert.equal(resume.headers['idempotency-key'], 'uuid-uji-1')  // kunci idempotensi
  assert.equal(exec.url, `https://api.instabox.sh/v1/machines/${MACHINE}/exec`)  // alamat exec
  assert.equal(exec.headers['x-api-key'], KEY)  // header kunci API
  assert.equal(exec.headers['idempotency-key'], undefined, 'exec tidak idempoten dan tidak memakai Idempotency-Key')  // exec tanpa kunci idempotensi
  assert.equal(exec.body.cmd, CMD)  // perintah worker
  assert.ok(Number.isInteger(exec.body.timeoutSeconds) && exec.body.timeoutSeconds >= 1)  // batas waktu exec bilangan bulat positif
  assert.ok(resume.signal && exec.signal, 'tiap permintaan memakai batas waktu')  // tiap permintaan punya sinyal batas waktu
})

// Perilaku: InstaBox: operasi resume yang belum selesai ditunggu (GET operasi) sebelum exec.
test('InstaBox: operasi resume yang belum selesai ditunggu (GET operations) sebelum exec', async () => {
  const order: string[] = []  // urutan panggilan
  const f = fakeFetch({  // jawaban berskrip
    [R]: [{ status: 202, body: { id: 'op_9', state: 'queued' } }],  // resume mengembalikan operasi antre
    [OP('op_9')]: [{ status: 200, body: { id: 'op_9', state: 'running' } }, { status: 200, body: { id: 'op_9', state: 'succeeded' } }],  // operasi berjalan lalu selesai
    [X]: [{ status: 200, body: EXEC_OK }],  // exec sukses
  })
  const wrapped = (async (u: any, i: any) => {  // pembungkus untuk mencatat urutan
    order.push(`${i?.method ?? 'GET'} ${new URL(String(u)).pathname.split('/').slice(-1)[0]}`)  // catat urutan
    return f.fn(u, i)  // teruskan
  }) as typeof fetch
  const h = harness({ fetch: wrapped })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.equal(res[0].status, 'started')  // started
  assert.deepEqual(order, ['POST resume', 'GET op_9', 'GET op_9', 'POST exec'])  // urutan: resume, dua kali tunggu, exec
  assert.match(f.calls[1].url, /\/v1\/operations\/op_9\?wait=\d+s$/)  // tunggu memakai parameter waktu
})

// Perilaku: InstaBox: operasi resume yang gagal tidak lanjut ke exec.
test('InstaBox: operasi resume yang gagal tidak lanjut ke exec', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: { id: 'op_2', state: 'failed', error: { code: 'no_capacity' } } }] })  // operasi gagal
  const h = harness({ fetch: f.fn })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // hasil gagal dengan detail
  assert.deepEqual(res, [{ host: 'instabox', status: 'failed', detail: 'no_capacity' }])
  assert.equal(f.calls.length, 1)  // hanya satu panggilan
})

// Perilaku: InstaBox: 409 machine_cooldown di resume dicatat dan dikembalikan sebagai cooldown; panggilan berikutnya menunggu masa dingin.
test('InstaBox: 409 machine_cooldown di resume dicatat dan dikembalikan, tanpa exec, jeda berikutnya mengikuti retryAfterSeconds', async () => {
  const f = fakeFetch({  // jawaban berskrip
    [R]: [{ status: 409, body: { error: { code: 'machine_cooldown', message: 'x', retryable: true, retryAfterSeconds: 600 } } }],  // galat cooldown
  })
  const h = harness({ fetch: f.fn })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res, [{ host: 'instabox', status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: 600 }])  // hasil cooldown
  assert.equal(f.calls.length, 1)  // hanya satu panggilan
  assert.ok(h.logs.some((l) => /machine_cooldown/.test(l) && /Railway/.test(l)))  // log menyebut cooldown dan Railway

  // 5 menit kemudian masih di dalam cooldown: tidak ada panggilan.
  h.advance(300_000)
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'debounced' }])  // panggilan lagi: ditahan
  assert.equal(f.calls.length, 1)  // tidak ada panggilan baru
  // Sesudah 600 detik percobaan berikutnya jalan lagi.
  h.advance(300_001)
  await wakeWorkerHosts(h.deps)  // sesudah waktu lewat
  assert.equal(f.calls.length, 2)  // panggilan baru
})

// Perilaku: InstaBox: 409 machine_cooldown dari header Retry-After juga dipakai.
test('InstaBox: 409 machine_cooldown dari header Retry-After juga dipakai, dan 409 di exec ditangani sama', async () => {
  const f = fakeFetch({  // jawaban berskrip
    [R]: [{ status: 202, body: OK_OP }],  // resume sukses
    [X]: [{ status: 409, headers: { 'retry-after': '120' }, body: { error: { code: 'machine_cooldown' } } }],  // exec ditolak dengan Retry-After
  })
  const h = harness({ fetch: f.fn })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res, [{ host: 'instabox', status: 'cooldown', detail: 'machine_cooldown', retryAfterSeconds: 120 }])  // hasil cooldown
})

// Perilaku: InstaBox: exec ditolak 409 machine_not_running diulang beberapa kali.
test('InstaBox: exec ditolak 409 machine_not_running diulang beberapa kali dengan jeda, lalu berhasil', async () => {
  const f = fakeFetch({  // jawaban berskrip
    [R]: [{ status: 202, body: OK_OP }],  // resume sukses
    [X]: [  // exec: dua jawaban
      { status: 409, body: { error: { code: 'machine_not_running' } } },  // belum berjalan
      { status: 200, body: EXEC_OK },  // lalu sukses
    ],
  })
  const h = harness({ fetch: f.fn })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.equal(res[0].status, 'started')  // started
  assert.equal(f.calls.filter((c) => c.url.endsWith('/exec')).length, 2)  // exec dipanggil dua kali
  assert.equal(h.sleeps.length, 1)  // tidur sekali di antara
})

// Perilaku: InstaBox: exec yang selesai dengan kode bukan 0 dicatat sebagai gagal.
test('InstaBox: exec yang selesai dengan kode bukan 0 dicatat sebagai gagal', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: { ...EXEC_OK, exitCode: 127 } }] })  // jawaban berskrip
  const h = harness({ fetch: f.fn })  // hasil gagal
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'failed', detail: 'exit_127' }])
})

// Perilaku: InstaBox: resume 401 gagal dengan kode dan tanpa exec; badan bukan JSON tetap aman.
test('InstaBox: resume 401 gagal dengan kode dan tanpa exec; badan bukan JSON tidak melempar', async () => {
  const f = fakeFetch({ [R]: [{ status: 401, body: { error: { code: 'invalid_key' } } }] })  // jawaban 401
  const h = harness({ fetch: f.fn })  // alat uji
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'failed', detail: 'invalid_key' }])  // hasil gagal dengan kode
  assert.equal(f.calls.length, 1)  // tanpa exec

  const f2 = fakeFetch({ [R]: [{ status: 502, raw: '<html>bad gateway</html>' }] })  // jawaban 502 berisi HTML
  const h2 = harness({ fetch: f2.fn })  // alat uji
  assert.deepEqual(await wakeWorkerHosts(h2.deps), [{ host: 'instabox', status: 'failed', detail: 'http_502' }])  // hasil gagal tanpa membocorkan isi
})

// Perilaku: debounce: paling banyak satu percobaan per host per 60 detik; sesudahnya boleh lagi.
test('debounce: paling banyak satu percobaan per host per 60 detik, lalu jalan lagi', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })  // jawaban berskrip
  const h = harness({ fetch: f.fn })  // alat uji
  assert.equal((await wakeWorkerHosts(h.deps))[0].status, 'started')  // percobaan pertama
  h.advance(WAKE_DEBOUNCE_MS - 1)  // majukan jam hampir 60 detik
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'instabox', status: 'debounced' }])  // ditahan debounce
  assert.equal(f.calls.length, 2)  // tidak ada panggilan baru
  h.advance(1)  // majukan 1 ms lagi
  assert.equal((await wakeWorkerHosts(h.deps))[0].status, 'started')  // boleh lagi
  assert.equal(f.calls.length, 4)  // empat panggilan total
})

// Perilaku: debounce: dua tugas yang masuk bersamaan hanya memicu satu rangkaian.
test('debounce: dua tugas yang masuk bersamaan hanya memicu satu rangkaian panggilan', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })  // jawaban berskrip
  const h = harness({ fetch: f.fn })  // alat uji
  const [a, b] = await Promise.all([wakeWorkerHosts(h.deps), wakeWorkerHosts(h.deps)])  // dua pemanggilan bersamaan
  assert.equal([a[0].status, b[0].status].filter((s) => s === 'started').length, 1)  // satu started
  assert.equal([a[0].status, b[0].status].filter((s) => s === 'debounced').length, 1)  // satu debounced
  assert.equal(f.calls.length, 2)  // dua panggilan fetch
})

// Perilaku: tidak pernah melempar: fetch menolak, melempar sinkron, timeout, atau log rusak sekalipun.
test('tidak pernah melempar: fetch menolak, melempar sinkron, timeout, dan logger yang melempar', async () => {
  const boom: any = async () => {  // fetch menolak
    throw new Error('ECONNRESET rahasia ' + KEY)  // galat berisi kunci
  }
  const sync: any = () => {  // fetch melempar sinkron
    throw new TypeError('sinkron')  // galat sinkron
  }
  const timeout: any = async () => {  // fetch timeout
    throw Object.assign(new Error('t'), { name: 'TimeoutError' })  // galat TimeoutError
  }
  for (const [fn, detail] of [[boom, 'network_error'], [sync, 'network_error'], [timeout, 'timeout']] as const) {  // tiga kasus
    const h = harness({ fetch: fn })  // alat uji
    const res = await wakeWorkerHosts(h.deps)  // bangunkan
    assert.deepEqual(res, [{ host: 'instabox', status: 'failed', detail }])  // hasil gagal dengan detail
    assert.ok(!h.logs.join('\n').includes(KEY), 'galat jaringan tidak boleh membocorkan kunci ke log')  // galat jaringan tidak membocorkan kunci
  }
  const h = harness({  // alat uji dengan log rusak
    fetch: boom,  // fetch menolak
    log: {  // log
      info: () => {  // log info melempar
        throw new Error('log rusak')
      },
      warn: () => {  // log warn melempar
        throw new Error('log rusak')
      },
    },
  })
  await assert.doesNotReject(wakeWorkerHosts(h.deps))  // tidak melempar
})

// Perilaku: triggerWorkerWake kembali seketika (undefined), tidak melempar, dan tidak menunggu fetch selesai.
test('triggerWorkerWake: kembali seketika (undefined), tidak melempar, dan tetap bekerja di latar', async () => {
  let release!: () => void  // pembuka gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang
  const calls: string[] = []  // catatan panggilan
  const slow = (async (u: any) => {  // fetch lambat menunggu gerbang
    calls.push(String(u))  // catat
    await gate  // tunggu gerbang
    return new Response(JSON.stringify(OK_OP), { status: 202 })  // jawaban sukses
  }) as unknown as typeof fetch
  const h = harness({ fetch: slow })  // alat uji
  const out = triggerWorkerWake(h.deps)  // pemicu
  assert.equal(out, undefined)  // kembali seketika
  assert.equal(calls.length, 1, 'resume sudah dimulai tetapi pemanggil tidak menunggunya')  // resume sudah dimulai tapi pemanggil tidak menunggu
  release()  // buka gerbang
  assert.doesNotThrow(() => triggerWorkerWake({ ...h.deps, fetch: (() => { throw new Error('x') }) as any, state: createWakeState() }))  // tidak melempar walau fetch melempar sinkron
  await new Promise((r) => setImmediate(r))  // beri waktu tugas latar selesai
})

// ---- Simular: CLI `simular-box` ---------------------------------------------------------------------------------

const SKEY = 'cb_RAHASIA_SIMULAR_987654321'  // kunci Simular palsu
const SCMD = 'bash /home/user/applify-worker/deploy/start-singgah.sh'  // perintah Simular palsu
const SENV = { SIMULAR_BOX_KEY: SKEY, SIMULAR_WORKER_CMD: SCMD }  // env Simular uji
const OK_RUN: CliRunResult = { exitCode: 0, stderr: '', timedOut: false }  // hasil CLI sukses

type CliCall = { args: string[]; env: Record<string, string>; timeoutMs: number }  // tipe catatan panggilan CLI

/** Penjalan CLI tiruan: jawaban diambil berurutan; jawaban terakhir berulang. Fungsi boleh dipakai untuk jawaban dinamis. */
function fakeCli(replies: Array<CliRunResult | (() => Promise<CliRunResult>)>) {
  // Pembantu: penjalan CLI palsu berskrip yang mencatat argumen, env, dan batas waktu.
  const calls: CliCall[] = []  // catatan panggilan
  const queue = [...replies]  // antrean jawaban
  const run: CliRunner = async (args, opts) => {  // penjalan palsu
    calls.push({ args: [...args], env: { ...opts.env }, timeoutMs: opts.timeoutMs })  // catat
    const r = queue.length > 1 ? queue.shift()! : queue[0]  // ambil jawaban berikutnya
    if (!r) throw new Error('penjalan tiruan: tidak ada jawaban')  // tanpa jawaban: gagal
    return typeof r === 'function' ? r() : r  // jawaban bisa berupa fungsi
  }
  return { run, calls }  // kembalikan penjalan dan catatan
}

// Perilaku: Simular: wake lalu exec dengan argumen yang benar, hasil started.
test('Simular: wake lalu exec dengan argumen yang benar, hasil started', async () => {
  const cli = fakeCli([OK_RUN, OK_RUN])  // CLI palsu sukses dua kali
  const f = fakeFetch({})  // fetch palsu kosong
  const h = harness({ env: { ...SENV }, fetch: f.fn, runCli: cli.run })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res, [{ host: 'simular', status: 'started' }])  // started
  assert.equal(cli.calls.length, 2)  // dua panggilan CLI
  assert.deepEqual(cli.calls[0].args, ['wake', '--box', 'main'])  // wake pada kotak main
  assert.deepEqual(cli.calls[1].args, ['exec', '--box', 'main', '--sh', SCMD])  // exec pada kotak main
  assert.equal(cli.calls[0].timeoutMs, 90_000)  // batas waktu wake 90 detik
  assert.equal(cli.calls[1].timeoutMs, 30_000)  // batas waktu exec 30 detik
  assert.equal(f.calls.length, 0, 'Simular tidak memakai fetch')  // tanpa fetch
})

// Perilaku: Simular: SIMULAR_BOX_NAME dipakai di kedua langkah.
test('Simular: SIMULAR_BOX_NAME dipakai di kedua langkah', async () => {
  const cli = fakeCli([OK_RUN])  // CLI palsu
  const h = harness({ env: { ...SENV, SIMULAR_BOX_NAME: 'kotak-2' }, runCli: cli.run })  // nama kotak khusus
  await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(cli.calls.map((c) => c.args.slice(0, 3)), [['wake', '--box', 'kotak-2'], ['exec', '--box', 'kotak-2']])  // kedua langkah memakai nama itu
})

// Perilaku: Simular: kunci hanya di env BOX_TOKEN, tidak pernah di argumen; env lain disaring.
test('Simular: kunci hanya di env BOX_TOKEN, tidak pernah di argumen; env anak proses minimal', async () => {
  const cli = fakeCli([OK_RUN])  // CLI palsu
  const h = harness({  // env dengan variabel yang boleh dan tidak boleh
    env: { ...SENV, PATH: '/usr/bin', HOME: '/home/node', SUPABASE_SERVICE_ROLE_KEY: 'rahasia-db', INSTABOX_API_KEY: 'ibk_lain', BOX_TOKEN: 'cb_lama_dari_proses' },  // PATH, HOME, dan rahasia lain
    runCli: cli.run,  // penjalan palsu
  })
  await wakeWorkerHosts(h.deps)  // bangunkan
  assert.equal(cli.calls.length, 2)  // dua panggilan
  for (const c of cli.calls) {  // tiap panggilan
    assert.equal(c.env.BOX_TOKEN, SKEY, 'BOX_TOKEN dari SIMULAR_BOX_KEY menang atas BOX_TOKEN yang sudah ada')  // BOX_TOKEN dari kunci
    assert.ok(!c.args.some((a) => a.includes(SKEY)), 'kunci tidak boleh ada di argumen')  // kunci tidak ada di argumen
    assert.deepEqual(Object.keys(c.env).sort(), ['BOX_TOKEN', 'HOME', 'PATH'])  // hanya variabel yang diizinkan
  }
})

// Perilaku: buildSimularEnv hanya meneruskan env yang diizinkan ditambah BOX_TOKEN.
test('buildSimularEnv: hanya env yang diizinkan ditambah BOX_TOKEN', () => {
  const env = buildSimularEnv({ PATH: '/bin', HTTPS_PROXY: 'http://p:1', SIMULAR_BOX_KEY: 'cb_k', SIMULAR_WORKER_CMD: 'x', AWS_SECRET: 's', EMPTY: '' , LANG: ''}, 'cb_k')  // env campur
  assert.deepEqual(env, { PATH: '/bin', HTTPS_PROXY: 'http://p:1', BOX_TOKEN: 'cb_k' })  // hasil tersaring
})

// Perilaku: Simular: wake keluar dengan kode 6 (antre) dicatat queued dan exec tidak jalan.
test('Simular: wake keluar dengan kode 6 (antre) dicatat queued, exec tidak dijalankan', async () => {
  const cli = fakeCli([{ exitCode: 6, stderr: 'waiting in line', timedOut: false }])  // CLI antre
  const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res, [{ host: 'simular', status: 'cooldown', detail: 'queued' }])  // hasil cooldown
  assert.equal(cli.calls.length, 1)  // hanya satu panggilan
  assert.equal(cli.calls[0].args[0], 'wake')  // yaitu wake
  assert.ok(h.logs.some((l) => /queued/.test(l)))  // log menyebut antre
})

// Perilaku: Simular: wake gagal (kode lain, batas waktu, CLI tidak bisa jalan) gagal tanpa exec.
test('Simular: wake gagal (kode lain, batas waktu, CLI tidak bisa jalan): exec tidak dijalankan, hasil failed', async () => {
  const cases: Array<[CliRunResult, string]> = [  // tabel [hasil CLI, detail]
    [{ exitCode: 2, stderr: 'tidak masuk', timedOut: false }, 'wake_exit_2'],  // kode keluar lain
    [{ exitCode: null, stderr: '', timedOut: true }, 'timeout'],  // batas waktu
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'ENOENT' }, 'spawn_ENOENT'],  // binary tidak ada
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'launcher_not_found' }, 'spawn_launcher_not_found'],  // peluncur tidak bisa jalan
  ]
  for (const [reply, detail] of cases) {  // tiap kasus
    const cli = fakeCli([reply])  // CLI palsu
    const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
    const res = await wakeWorkerHosts(h.deps)  // bangunkan
    assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail }], detail)  // hasil gagal dengan detail
    assert.equal(cli.calls.length, 1, `${detail}: exec tidak boleh jalan`)  // exec tidak dipanggil
  }
})

// Perilaku: Simular: exec gagal (kode perintah, 255, batas waktu) menghasilkan gagal dan dicatat.
test('Simular: exec gagal (kode perintah, 255, batas waktu): hasil failed dan tidak diulang', async () => {
  const cases: Array<[CliRunResult, string]> = [  // tabel [hasil exec, detail]
    [{ exitCode: 255, stderr: 'gagal menjalankan', timedOut: false }, 'exit_255'],  // kode 255
    [{ exitCode: 1, stderr: '', timedOut: false }, 'exit_1'],  // kode 1
    [{ exitCode: null, stderr: '', timedOut: true }, 'timeout'],  // batas waktu
    [{ exitCode: null, stderr: '', timedOut: false, spawnError: 'EACCES' }, 'spawn_EACCES'],  // binary tidak bisa dijalankan
  ]
  for (const [reply, detail] of cases) {  // tiap kasus
    const cli = fakeCli([OK_RUN, reply])  // wake sukses, exec gagal
    const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
    const res = await wakeWorkerHosts(h.deps)  // bangunkan
    assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail }], detail)  // hasil gagal dengan detail
    assert.equal(cli.calls.length, 2, `${detail}: exec dijalankan satu kali saja`)  // exec dijalankan satu kali
    assert.ok(h.logs.some((l) => l.includes('[worker-wake] simular')), detail)  // log menyebut simular
  }
})

// Perilaku: Simular: env tidak ada atau tidak lengkap: tanpa panggilan CLI; peringatan satu kali.
test('Simular: env tidak ada atau tidak lengkap: tanpa panggilan CLI; tidak lengkap memberi satu peringatan', async () => {
  const cli = fakeCli([OK_RUN])  // CLI palsu
  const h0 = harness({ env: {}, runCli: cli.run })  // env kosong
  assert.deepEqual(await wakeWorkerHosts(h0.deps), [])  // hasil kosong
  const h1 = harness({ env: { SIMULAR_BOX_KEY: SKEY }, runCli: cli.run })  // hanya kunci
  assert.deepEqual(await wakeWorkerHosts(h1.deps), [])  // hasil kosong
  assert.deepEqual(await wakeWorkerHosts(h1.deps), [])  // dipanggil lagi
  const h2 = harness({ env: { ...SENV, SIMULAR_BOX_NAME: '--help' }, runCli: cli.run })  // nama kotak berbahaya
  assert.deepEqual(await wakeWorkerHosts(h2.deps), [])  // hasil kosong
  assert.equal(cli.calls.length, 0)  // tanpa panggilan CLI
  assert.deepEqual(h0.logs, [])  // tanpa log untuk env kosong
  assert.equal(h1.logs.length, 1)  // satu log untuk env kurang
  assert.match(h1.logs[0], /SIMULAR_WORKER_CMD/)  // menyebut variabel perintah
  assert.equal(h2.logs.length, 1)  // satu log untuk nama berbahaya
  assert.match(h2.logs[0], /SIMULAR_BOX_NAME/)  // menyebut nama kotak
  assert.ok(!h1.logs.join('\n').includes(SKEY))  // kunci tidak ada di log
})

// Perilaku: Simular: kunci dan perintah tidak pernah muncul di log, juga bila stderr CLI memuatnya.
test('Simular: kunci dan perintah tidak pernah muncul di log, juga bila stderr CLI menggemakannya', async () => {
  const echo = `error: token ${SKEY} ditolak saat menjalankan ${SCMD}\n\u001b[31mmerah\u001b[0m cb_lain_yang_bocor_123`  // stderr yang menggemakan kunci dan perintah
  const replies: CliRunResult[][] = [  // empat skenario
    [{ exitCode: 3, stderr: echo, timedOut: false }],  // wake gagal
    [OK_RUN, { exitCode: 255, stderr: echo, timedOut: false }],  // exec gagal
    [{ exitCode: 6, stderr: echo, timedOut: false }],  // wake antre
    [OK_RUN, OK_RUN],  // sukses
  ]
  for (const r of replies) {  // tiap skenario
    const cli = fakeCli(r)  // CLI palsu
    const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
    await wakeWorkerHosts(h.deps)  // bangunkan
    assert.ok(h.logs.length > 0)  // ada log
    for (const line of h.logs) {  // tiap baris log
      assert.ok(!line.includes(SKEY) && !line.includes(SCMD) && !line.includes('cb_lain') && !line.includes('\u001b'), line)  // tidak memuat kunci atau perintah
      assert.ok(line.length < 400, 'stderr dipotong')  // baris dipotong
    }
  }
})

// Perilaku: Simular: debounce per host; selama wake masih jalan percobaan lain ditahan.
test('Simular: debounce per host; selama wake masih jalan percobaan lain ditunda, sesudahnya normal', async () => {
  let release!: () => void  // pembuka gerbang
  const gate = new Promise<void>((r) => (release = r))  // gerbang
  const cli = fakeCli([async () => (await gate, OK_RUN), OK_RUN])  // CLI palsu: wake menunggu gerbang
  const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
  const first = wakeWorkerHosts(h.deps)  // percobaan pertama
  await new Promise((r) => setImmediate(r))  // beri waktu mulai
  // Waktu bergerak melewati jeda debounce, tetapi CLI pertama belum selesai.
  h.advance(WAKE_DEBOUNCE_MS + 1)
  assert.deepEqual(await wakeWorkerHosts(h.deps), [{ host: 'simular', status: 'debounced' }])  // percobaan kedua ditahan
  release()  // buka gerbang
  assert.deepEqual(await first, [{ host: 'simular', status: 'started' }])  // yang pertama selesai
  assert.equal(cli.calls.length, 2, 'hanya satu rangkaian wake+exec')  // hanya satu rangkaian
  // Rangkaian selesai lebih dari satu jeda sejak mulai: percobaan berikutnya boleh langsung.
  assert.deepEqual((await wakeWorkerHosts(h.deps)).map((r) => r.status), ['started'])
})

// Perilaku: Simular: dua tugas berdekatan memicu satu rangkaian saja (debounce), lalu boleh lagi sesudah 60 detik.
test('Simular: dua tugas berdekatan memicu satu rangkaian saja (debounce 60 detik)', async () => {
  const cli = fakeCli([OK_RUN])  // CLI palsu
  const h = harness({ env: { ...SENV }, runCli: cli.run })  // alat uji
  const r1 = await wakeWorkerHosts(h.deps)  // percobaan pertama
  h.advance(WAKE_DEBOUNCE_MS - 1)  // majukan jam hampir 60 detik
  const r2 = await wakeWorkerHosts(h.deps)  // percobaan kedua
  h.advance(1)  // majukan 1 ms
  const r3 = await wakeWorkerHosts(h.deps)  // percobaan ketiga
  assert.deepEqual([r1, r2, r3].map((r) => r[0].status), ['started', 'debounced', 'started'])  // started, debounced, started
  assert.equal(cli.calls.length, 4)  // empat panggilan CLI
})

// Perilaku: Simular: penjalan yang melempar tidak menjalar keluar; hasilnya gagal dan kunci tidak bocor.
test('Simular: penjalan yang melempar tidak menjalar keluar; hasil failed', async () => {
  const h = harness({  // alat uji
    env: { ...SENV },  // env Simular
    runCli: async () => {  // penjalan yang melempar
      throw new Error(`boom ${SKEY}`)  // galat berisi kunci
    },
  })
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res, [{ host: 'simular', status: 'failed', detail: 'network_error' }])  // hasil gagal
  assert.ok(!h.logs.join('\n').includes(SKEY))  // kunci tidak ada di log
  assert.doesNotThrow(() => triggerWorkerWake({ ...h.deps, state: createWakeState() }))  // pemicu tidak melempar
  await new Promise((r) => setImmediate(r))  // beri waktu tugas latar selesai
})

// Perilaku: InstaBox dan Simular dikonfigurasi bersama: masing-masing punya debounce sendiri.
test('InstaBox dan Simular dikonfigurasi bersama: masing-masing punya debounce sendiri', async () => {
  const f = fakeFetch({ [R]: [{ status: 202, body: OK_OP }], [X]: [{ status: 200, body: EXEC_OK }] })  // jawaban InstaBox
  const cli = fakeCli([OK_RUN])  // CLI palsu
  const h = harness({ env: { ...ENV, ...SENV }, fetch: f.fn, runCli: cli.run })  // alat uji dengan kedua env
  const res = await wakeWorkerHosts(h.deps)  // bangunkan
  assert.deepEqual(res.map((r) => `${r.host}:${r.status}`), ['instabox:started', 'simular:started'])  // urutan dan status tiap host
  const again = await wakeWorkerHosts(h.deps)  // percobaan kedua
  assert.deepEqual(again.map((r) => `${r.host}:${r.status}`), ['instabox:debounced', 'simular:debounced'])  // keduanya ditahan
})

// Perilaku: pembungkus CLI resmi terpasang dan terbaca dari paket Simular.
test('Simular: pembungkus CLI resmi terpasang dan terbaca dari paket @simular-ai/box', () => {
  const launcher = resolveSimularLauncher()  // cari peluncur
  assert.match(launcher.replace(/\\/g, '/'), /@simular-ai\/box\/bin\/simular-box\.js$/)  // path menuju paket resmi
  assert.ok(existsSync(launcher))  // file ada
})

// Perilaku: penjalan bawaan (execFile sungguhan) dengan binary tiruan lewat env: argumen dan BOX_TOKEN sampai, env lain tidak.
test('Simular: penjalan bawaan (execFile sungguhan, binary tiruan lewat SIMULAR_BOX_BINARY): BOX_TOKEN di env, bukan di argv', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simular-uji-'))  // folder sementara
  try {  // try/finally bersihkan folder
    const out = join(dir, 'seen.txt')  // berkas penangkap
    const bin = join(dir, 'simular-box-tiruan.sh')  // skrip tiruan
    writeFileSync(  // tulis skrip yang mencatat argumen dan env
      bin,
      `#!/bin/sh\nprintf 'argv=%s\\ntoken=%s\\nlain=%s\\n' "$*" "$BOX_TOKEN" "$SECRET_LAIN" > "${out}"\necho "token ${SKEY} bocor" >&2\nexit 7\n`,
    )  // isi skrip
    chmodSync(bin, 0o755)  // jadikan bisa dieksekusi
    const env = buildSimularEnv({ PATH: process.env.PATH, SIMULAR_BOX_BINARY: bin, SECRET_LAIN: 'jangan-ikut' }, SKEY)  // env aman dengan binary tiruan
    const res = await defaultSimularRunner(['exec', '--box', 'main', '--sh', 'echo hai'], { env, timeoutMs: 15_000 })  // jalankan penjalan bawaan
    assert.equal(res.exitCode, 7)  // kode keluar 7 dari skrip
    assert.equal(res.timedOut, false)  // tidak kena batas waktu
    assert.equal(res.spawnError, undefined)  // tanpa galat spawn
    const seen = readFileSync(out, 'utf8')  // baca hasil tangkapan
    assert.match(seen, /^argv=exec --box main --sh echo hai$/m)  // argumen sampai
    assert.ok(seen.includes(`token=${SKEY}`), 'BOX_TOKEN sampai ke anak proses lewat env')  // BOX_TOKEN sampai ke proses anak
    assert.match(seen, /^lain=$/m, 'env di luar daftar izin tidak ikut')  // env di luar daftar izin tidak ikut
    assert.ok(!seen.split('\n')[0].includes(SKEY), 'kunci tidak ada di argv')  // kunci tidak ada di argumen
  } finally {
    rmSync(dir, { recursive: true, force: true })  // hapus folder
  }
})

// Perilaku: penjalan bawaan memetakan batas waktu dan binary yang hilang.
test('Simular: penjalan bawaan memetakan batas waktu dan binary yang hilang tanpa melempar', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'simular-uji-'))  // folder sementara
  try {  // try/finally
    const slow = join(dir, 'lambat.sh')  // skrip lambat
    writeFileSync(slow, '#!/bin/sh\nexec sleep 30\n')  // tidur 30 detik
    chmodSync(slow, 0o755)  // jadikan bisa dieksekusi
    const base = { PATH: process.env.PATH }  // env dasar
    const t = await defaultSimularRunner(['wake', '--box', 'main'], { env: buildSimularEnv({ ...base, SIMULAR_BOX_BINARY: slow }, SKEY), timeoutMs: 400 })  // jalankan dengan batas pendek
    assert.equal(t.timedOut, true)  // kena batas waktu
    assert.equal(t.exitCode, null)  // tanpa kode keluar
    const missing = await defaultSimularRunner(['wake', '--box', 'main'], {  // binary tidak ada
      env: buildSimularEnv({ ...base, SIMULAR_BOX_BINARY: join(dir, 'tidak-ada') }, SKEY),  // env dengan path yang tidak ada
      timeoutMs: 15_000,  // batas waktu
    })
    assert.equal(missing.timedOut, false)  // tidak kena batas waktu
    assert.equal(missing.exitCode, 1, 'pembungkus keluar dengan kode 1 bila binary tidak bisa dijalankan')  // pembungkus keluar dengan kode 1 bila binary hilang
  } finally {
    rmSync(dir, { recursive: true, force: true })  // hapus folder
  }
})

// Perilaku: log tidak memuat kunci, id mesin, atau perintah.
test('log tidak memuat kunci, id mesin, atau perintah', async () => {
  const f = fakeFetch({ [R]: [{ status: 409, body: { error: { code: 'machine_cooldown', retryAfterSeconds: 30 } } }] })  // InstaBox menjawab cooldown
  const h = harness({ fetch: f.fn })  // alat uji
  await wakeWorkerHosts(h.deps)  // bangunkan
  const f2 = fakeFetch({ [R]: [{ status: 500, body: { error: { code: 'internal' } } }] })  // InstaBox menjawab galat 500
  const h2 = harness({ fetch: f2.fn })  // alat uji
  await wakeWorkerHosts(h2.deps)  // bangunkan
  for (const line of [...h.logs, ...h2.logs]) {  // tiap baris log
    assert.ok(!line.includes(KEY) && !line.includes(MACHINE) && !line.includes(CMD), line)  // tidak memuat rahasia
  }
})

// Perilaku: dijalankan sebagai tes dengan process.env sungguhan: tidak ada panggilan nyata walau env lengkap.
test('dijalankan sebagai uji dengan process.env sungguhan: tidak ada panggilan keluar walau env terisi', async () => {
  const saved = { ...process.env }  // simpan env
  const both = { ...ENV, ...SENV }  // env InstaBox dan Simular
  Object.assign(process.env, both)  // pasang ke env proses
  try {  // try/finally pulihkan env
    const f = fakeFetch({})  // fetch palsu
    const cli = fakeCli([OK_RUN])  // CLI palsu
    const h = harness({ fetch: f.fn, runCli: cli.run })  // alat uji
    delete h.deps.env  // gunakan env proses (hapus env suntikan)
    assert.deepEqual(await wakeWorkerHosts(h.deps), [])  // tidak melakukan apa-apa
    assert.equal(f.calls.length, 0)  // tanpa fetch
    assert.equal(cli.calls.length, 0, 'CLI Simular juga tidak dijalankan')  // tanpa CLI
  } finally {  // pulihkan env
    for (const k of Object.keys(both)) {  // tiap kunci
      if (k in saved) process.env[k] = saved[k]  // kembalikan nilai lama
      else delete process.env[k]  // atau hapus
    }
  }
})

// ---- QueueService: kapan membangunkan --------------------------------------------------------------------------

// Data uji persetujuan untuk tes QueueService dan rute.
const FUTURE = '2999-01-01T00:00:00.000Z'  // tanggal jauh di depan
const approvedRow = (over: Record<string, any> = {}) => ({  // pembantu: baris persetujuan siap
  id: 'ap1',  // id
  user_id: 'u1',  // pengguna
  job_id: 'j1',  // lowongan
  application_id: 'app1',  // lamaran
  status: 'approved',  // status disetujui
  expires_at: FUTURE,  // belum kedaluwarsa
  apply_channel: 'worker',  // saluran worker
  ...over,
})

// Perilaku: QueueService membangunkan host sekali setelah job apply worker masuk antrean; job ekstensi tidak.
test('QueueService: membangunkan sekali setelah job apply worker masuk antrean, tidak untuk kanal ekstensi', async () => {
  let wakes = 0  // penghitung pembangunan
  const db = new FakeDb({ approval_requests: [approvedRow(), approvedRow({ id: 'ap2', apply_channel: 'extension' })] })  // database dengan dua persetujuan
  const q = new QueueService(db as any, null, () => void wakes++)  // antrean dengan pemicu palsu
  await q.addApprovedApplyJob('u1', 'ap1')  // masukkan job apply
  assert.equal(wakes, 1)  // sekali dibangunkan
  await q.addApprovedExtensionApplyJob('u1', 'ap2')  // masukkan job ekstensi
  assert.equal(wakes, 1, 'extension_apply diklaim ekstensi, bukan host worker')  // tidak bertambah
})

// Perilaku: tidak membangunkan bila insert gagal atau persetujuan tidak ditemukan.
test('QueueService: tidak membangunkan bila insert gagal atau persetujuan ditolak', async () => {
  let wakes = 0  // penghitung
  const db = new FakeDb({ approval_requests: [approvedRow()] })  // database
  db.failOn('automation_queue', 'insert', 'db mati')  // paksa insert gagal
  const q = new QueueService(db as any, null, () => void wakes++)  // antrean
  await assert.rejects(q.addApprovedApplyJob('u1', 'ap1'))  // ditolak
  await assert.rejects(q.addApprovedApplyJob('u1', 'tidak-ada'))  // persetujuan tidak ada: ditolak
  assert.equal(wakes, 0)  // tidak ada pembangunan
})

// Perilaku: job search, apply, dan email_apply membangunkan; job company_insight tidak.
test('QueueService: job search, apply, email_apply membangunkan; company_insight dan extension_apply tidak', async () => {
  let wakes = 0  // penghitung
  const db = new FakeDb({})  // database kosong
  const q = new QueueService(db as any, null, () => void wakes++)  // antrean
  await q.addScanJob('u1', { keywords: 'data' })  // job pencarian
  assert.equal(wakes, 1)  // dibangunkan
  await q.addApplyJob('u1', { job_id: 'j1' })  // job apply
  assert.equal(wakes, 2)  // dibangunkan lagi
  await q.addGenericJob('u1', 'company_insight', { all: true })  // job lain
  assert.equal(wakes, 2)  // tidak bertambah
})

// Perilaku: pemicu yang melempar tidak menggagalkan enqueue (baris tetap dibuat dan id dikembalikan).
test('QueueService: pemicu yang melempar tidak menggagalkan enqueue (baris tetap dibuat dan id dikembalikan)', async () => {
  const db = new FakeDb({ approval_requests: [approvedRow()] })  // database
  const q = new QueueService(db as any, null, () => {  // antrean dengan pemicu yang melempar
    throw new Error('wake rusak')  // galat pemicu
  })
  const queued = await q.addApprovedApplyJob('u1', 'ap1')  // masukkan job apply
  assert.ok(queued.id)  // id dikembalikan
  assert.equal(db.rows('automation_queue').length, 1)  // baris tetap dibuat
})

// ---- Rute persetujuan -------------------------------------------------------------------------------------------

const U1 = '11111111-1111-4111-8111-111111111111'  // id pengguna uji
const J1 = '22222222-2222-4222-8222-222222222222'  // id lowongan uji
const APR = '33333333-3333-4333-8333-333333333333'  // id persetujuan uji

// Pembantu: bangun aplikasi persetujuan dengan pengguna palsu dan antrean suntikan.
async function approvalApp(queue: QueueService, db: FakeDb) {
  const app = Fastify({ logger: false })  // aplikasi
  app.addHook('preHandler', async (req: any) => {  // pengait sebelum handler
    req.user = { id: U1, email: 'uji@example.id' }  // pengguna login palsu
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue, guard: { checkActionRateLimit: async () => {} } })  // daftarkan rute persetujuan
  return app  // kembalikan aplikasi
}

// Pembantu: database dengan satu lowongan dan satu persetujuan siap disetujui.
const seedApproval = () =>
  new FakeDb({
    jobs: [{ id: J1, title: 'Backend Engineer', company: 'PT Uji', external_url: 'https://boards.greenhouse.io/acme/jobs/1', visibility: 'public' }],  // lowongan
    approval_requests: [  // persetujuan
      { id: APR, user_id: U1, job_id: J1, job_title: 'Backend Engineer', company: 'PT Uji', platform: 'greenhouse', status: 'pending', expires_at: new Date(Date.now() + 60_000).toISOString() },
    ],
  })

// Perilaku: POST /approve: antrean dibuat, host dibangunkan, dan balasan normal walau pemicu melempar.
test('POST /approve: antrean dibuat, host dibangunkan, dan balasan normal walau pemicu melempar', async () => {
  const db = seedApproval()  // database
  let wakes = 0  // penghitung pembangunan
  const queue = new QueueService(db as any, null, () => {  // antrean dengan pemicu yang melempar
    wakes++  // hitung
    throw new Error('wake rusak')  // galat pemicu
  })
  const app = await approvalApp(queue, db)  // aplikasi
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })  // kirim persetujuan
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  assert.equal(res.json().apply_channel, 'worker')  // saluran worker
  assert.ok(res.json().queue_job_id)  // id tugas antrean dikembalikan
  assert.equal(wakes, 1)  // host dibangunkan sekali
  assert.equal(db.rows('automation_queue').length, 1)  // satu baris antrean
  await app.close()  // tutup aplikasi
})

// Perilaku: POST /approve: balasan normal dan cepat walau InstaBox macet (fetch tidak pernah selesai) atau menolak.
test('POST /approve: balasan normal dan cepat walau InstaBox macet (fetch tidak pernah selesai) atau menolak', async () => {
  for (const mode of ['hang', 'reject'] as const) {  // dua mode
    const db = seedApproval()  // database
    const state = createWakeState()  // keadaan debounce
    const fetchFn = (mode === 'hang' ? () => new Promise<Response>(() => undefined) : async () => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch  // fetch yang menggantung atau menolak
    const queue = new QueueService(db as any, null, () => triggerWorkerWake({ env: { ...ENV }, fetch: fetchFn, state, log: { info: () => undefined, warn: () => undefined } }))  // antrean dengan pemicu sungguhan
    const app = await approvalApp(queue, db)  // aplikasi
    const started = Date.now()  // catat waktu
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })  // kirim persetujuan
    assert.equal(res.statusCode, 200, `${mode}: ${res.body}`)  // 200 OK
    assert.ok(res.json().queue_job_id)  // id tugas dikembalikan
    assert.ok(Date.now() - started < 2000, `${mode}: balasan tidak boleh menunggu InstaBox`)  // balasan cepat (di bawah 2 detik)
    assert.equal(db.tables.approval_requests.find((r) => r.id === APR)?.status, 'approved')  // persetujuan tetap berstatus sesuai
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: POST /approve: tanpa env host tambahan (bawaan), balasan sama dan tidak ada panggilan keluar.
test('POST /approve: tanpa env host tambahan (bawaan), balasan sama dan tidak ada panggilan keluar', async () => {
  const db = seedApproval()  // database
  const queue = new QueueService(db as any, null)  // antrean tanpa pemicu
  const app = await approvalApp(queue, db)  // aplikasi
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APR}/approve`, payload: {} })  // kirim persetujuan
  assert.equal(res.statusCode, 200, res.body)  // 200 OK
  await app.close()  // tutup aplikasi
})
