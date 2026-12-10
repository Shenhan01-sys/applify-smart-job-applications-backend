// FILE TES: tests/ai-guard-rpc.test.ts. Menguji jalur utama batas laju AI lewat RPC atomik consume_ai_rate_slot: services/ai-guard.service.ts (check, checkActionRateLimit, checkImportRate),
// dengan cadangan jalur lama (baca-lalu-catat) bila fungsi SQL belum ada. Jenis: tes unit tanpa jaringan; AtomicDb meniru fungsi SQL (periksa dua jendela lalu tulis baris, tanpa jeda di tengah).
// Cara menjalankan: `npx tsx --test tests/ai-guard-rpc.test.ts`. Konsep: fail-closed = bila pemeriksaan batas gagal karena galat, permintaan DITOLAK (503), bukan diloloskan.
// Padanan Laravel: RateLimiter::attempt() pada Redis atomik, dengan cadangan pengecekan manual di tabel log.
import { test, beforeEach, afterEach, mock } from 'node:test'  // test, hook, dan mock bawaan node:test (mock.method untuk memantau console)
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import {  // penjaga yang diuji dan konstanta terkait
  AiGuardService,
  AiAccessError,
  AI_REQUEST_ACTION,
  RATE_SLOT_RPC,
  resetRateSlotRpcWarningForTests,
  type AiLimits,
} from '../services/ai-guard.service.ts'
import { KeyedMutex, NO_LOCK } from '../services/keyed-mutex.ts'  // mutex per kunci dan NO_LOCK

/**
 * Jalur utama batas laju: RPC atomik consume_ai_rate_slot (database/migrations/DRAFT_2026-11-26_ai_rate_limit_atomic.sql).
 * Database tiruan tanpa jaringan. AtomicDb meniru fungsi SQL-nya: periksa dua jendela lalu tulis baris dalam satu
 * langkah tanpa jeda di tengah (seperti kunci advisory), dengan satu giliran event loop sebelum mulai (seperti jaringan).
 */

const NOW = new Date('2026-11-26T10:00:00.000Z')  // waktu tetap
const NOW_MS = NOW.getTime()  // versi milidetik
const ago = (sec: number) => new Date(NOW_MS - sec * 1000).toISOString()  // pembuat cap waktu N detik lalu
const LIMITS: AiLimits = { perMinute: 3, perHour: 5 }  // batas: 3 per menit, 5 per jam
const BURST = 20  // jumlah permintaan paralel

type Err = { code?: string; message: string }  // bentuk galat database
type RateMode = 'atomic' | { error: Err } | { data: unknown }  // mode jawaban RPC batas laju: atomik, galat, atau data tertentu

// DB tiruan: meniru fungsi SQL atomik (tanpa await di bagian periksa-dan-tulis), mencatat panggilan, dan bisa dipaksa galat atau jawaban aneh.
class AtomicDb extends FakeDb {
  rateMode: RateMode = 'atomic'  // mode jawaban RPC batas laju
  rateCalls: Array<Record<string, any>> = []  // rekaman argumen panggilan RPC batas laju
  quotaCalls = 0  // jumlah panggilan RPC kuota
  quotaRow: any = { allowed: true, used: 2, limit_qty: 10, remaining: 8, period: 'monthly' }  // baris kuota palsu
  /** Tabel yang disentuh lewat from(): jalur RPC tidak boleh membaca atau menulis application_logs sendiri. */
  fromCalls: string[] = []  // tabel yang disentuh lewat from(): jalur RPC tidak boleh memakainya

  from(table: string) {
    this.fromCalls.push(table)  // catat tabel
    const q: any = super.from(table)
    const insert = q.insert.bind(q)  // insert asli
    const stamp = (r: any) => ({ created_at: NOW.toISOString(), ...r })  // pemberi cap waktu
    q.insert = (payload: any) => insert(Array.isArray(payload) ? payload.map(stamp) : stamp(payload))  // insert dengan cap waktu tetap
    return q
  }

  async rpc(fn: string, args: any) {  // rpc palsu
    await new Promise((r) => setImmediate(r))  // lepas giliran seperti jaringan
    if (fn === 'get_quota_status') {  // RPC kuota bulanan
      this.quotaCalls++  // hitung panggilan
      return { data: [this.quotaRow], error: null }  // kembalikan baris kuota
    }
    assert.equal(fn, RATE_SLOT_RPC)  // selain kuota, hanya RPC batas laju yang boleh dipanggil
    this.rateCalls.push(args)  // catat argumen
    if (this.rateMode !== 'atomic') {  // mode non-atomik: kembalikan galat atau data aneh yang diatur tes
      return 'error' in this.rateMode ? { data: null, error: this.rateMode.error } : { data: this.rateMode.data, error: null }  // bentuk jawaban
    }
    // ---- bagian atomik: tidak ada await dari sini sampai insert ----
    const mine = this.rows('application_logs')  // baris milik pengguna dan aksi ini
      .filter((r) => r.user_id === args.p_user_id && r.action === args.p_action)
      .map((r) => Date.parse(r.created_at))
      .sort((a, b) => b - a)  // urut dari terbaru
    let wait = 0
    for (const [windowMs, max] of [[60_000, args.p_per_minute], [3_600_000, args.p_per_hour]] as const) {  // dua jendela: 1 menit dan 1 jam
      const recent = mine.filter((t) => t >= NOW_MS - windowMs).slice(0, max)  // baris dalam jendela, dipotong sebesar batas
      if (recent.length >= max) wait = Math.max(wait, Math.max(1, Math.ceil((recent[recent.length - 1] + windowMs - NOW_MS) / 1000)))  // jendela penuh: hitung detik tunggu
    }
    if (wait > 0) return { data: { allowed: false, retry_after_sec: wait }, error: null }  // ditolak dengan retry_after_sec
    this.rows('application_logs').push({  // tulis baris slot yang dipakai
      user_id: args.p_user_id,
      action: args.p_action,
      platform: 'ai',
      status: 'success',
      details: { route: args.p_route },
      created_at: NOW.toISOString(),
    })
    return { data: { allowed: true }, error: null }  // diizinkan
  }
}

// Pembantu: baris application_logs pengguna dengan aksi tertentu.
const rows = (db: FakeDb, action: string, userId = 'u1') => db.rows('application_logs').filter((r) => r.user_id === userId && r.action === action)
// Pembantu: membuat N baris log fiktif sekian detik lalu (untuk menyiapkan keadaan hampir penuh).
const seed = (n: number, secondsAgo: number, action = AI_REQUEST_ACTION, userId = 'u1') =>
  Array.from({ length: n }, () => ({ user_id: userId, action, status: 'success', created_at: ago(secondsAgo) }))
// Pembantu: penjaga dengan DB tiruan, waktu tetap, dan mutex (bawaan KeyedMutex).
const guardFor = (db: AtomicDb, locks = new KeyedMutex()) => new AiGuardService(db as any, LIMITS, () => NOW, locks)
// Pembantu: kode galat dari hasil Promise.allSettled yang ditolak.
const rejectedCodes = (res: PromiseSettledResult<unknown>[]) =>
  res.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as AiAccessError).code)
// Pembantu: ubah galat menjadi objek polos agar bisa dibandingkan jalur RPC dan jalur lama.
const plain = (e: AiAccessError) => ({ statusCode: e.statusCode, code: e.code, message: e.message, extra: e.extra })

let warn: ReturnType<typeof mock.method>  // pemantau console.warn
let errorLog: ReturnType<typeof mock.method>  // pemantau console.error
beforeEach(() => {  // sebelum tiap tes
  resetRateSlotRpcWarningForTests()  // reset penanda peringatan sekali per proses
  warn = mock.method(console, 'warn', () => {})  // bungkam dan pantau console.warn
  errorLog = mock.method(console, 'error', () => {})  // bungkam dan pantau console.error
})
afterEach(() => mock.restoreAll())  // sesudah tiap tes: pulihkan console

// ---- RPC mengizinkan ------------------------------------------------------------------------------------------

// Kasus: RPC mengizinkan -> lolos, argumen RPC tepat, penjaga tidak membaca atau menulis application_logs sendiri, kuota bulanan diperiksa.
test('check: RPC allowed -> lolos, argumen RPC tepat, tidak membaca/menulis application_logs sendiri, kuota diperiksa', async () => {
  const db = new AtomicDb()
  const { quota } = await guardFor(db).check('u1', '/cover-letter')  // ambil ringkasan kuota dari check
  assert.deepEqual(quota, { quota: 10, used: 2, remaining: 8, allowed: true })  // ringkasan kuota sesuai baris palsu
  assert.deepEqual(db.rateCalls, [{ p_user_id: 'u1', p_action: 'ai_request', p_per_minute: 3, p_per_hour: 5, p_route: '/cover-letter' }])  // argumen RPC: pengguna, aksi, batas per menit dan per jam, rute
  assert.equal(db.quotaCalls, 1)  // kuota diperiksa sekali
  assert.deepEqual(db.fromCalls, [], 'jalur atomik tidak memakai baca-lalu-catat')  // jalur atomik tidak memakai baca-lalu-catat
  assert.deepEqual(db.writes, [])  // penjaga tidak menulis sendiri
  assert.equal(rows(db, AI_REQUEST_ACTION).length, 1, 'baris dicatat oleh RPC')  // baris dicatat oleh RPC
  assert.equal(warn.mock.callCount(), 0)  // tidak ada peringatan
})

// Kasus: checkActionRateLimit dan checkImportRate memakai action masing-masing (ai_regenerate, profile_import) dan tidak memeriksa kuota.
test('checkActionRateLimit dan checkImportRate: RPC allowed memakai action masing-masing dan tanpa kuota', async () => {
  const db = new AtomicDb()
  const guard = guardFor(db)
  await guard.checkActionRateLimit('u1', 'ai_regenerate', '/api/approvals/1/regenerate')  // batas per aksi regenerasi
  await guard.checkImportRate('u1', '/api/profile/import/linkedin-pdf')  // batas impor profil
  assert.deepEqual(
    db.rateCalls.map((c) => [c.p_action, c.p_route, c.p_per_minute, c.p_per_hour]),  // argumen RPC tiap panggilan
    [['ai_regenerate', '/api/approvals/1/regenerate', 3, 5], ['profile_import', '/api/profile/import/linkedin-pdf', 3, 5]],
  )
  assert.equal(db.quotaCalls, 0)  // kuota bulanan tidak diperiksa
  assert.deepEqual(db.fromCalls, [])  // tidak memakai from()
  assert.equal(rows(db, 'ai_regenerate').length, 1)  // satu baris ai_regenerate
  assert.equal(rows(db, 'profile_import').length, 1)  // satu baris profile_import
})

// ---- RPC menolak ----------------------------------------------------------------------------------------------

// Kasus: RPC menolak -> 429 rate_limited dengan retryAfterSec dari RPC; kuota tidak diperiksa dan tidak ada baris baru.
test('check: RPC denied -> 429 rate_limited dengan retryAfterSec dari RPC, kuota tidak diperiksa, tidak ada baris baru', async () => {
  const db = new AtomicDb({ application_logs: [...seed(1, 50), ...seed(1, 30), ...seed(1, 10)] })  // tiga baris terakhir 50, 30, 10 detik lalu: jendela menit penuh
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => {  // harus ditolak
    assert.ok(e instanceof AiAccessError)  // kelas galat akses
    assert.equal(e.statusCode, 429)  // HTTP 429
    assert.equal(e.code, 'rate_limited')  // kode rate_limited
    assert.equal(e.extra.retryAfterSec, 10)  // tunggu 10 detik (baris terlama + 60 - sekarang)
    assert.deepEqual(e.extra.limits, LIMITS)  // batas ikut dalam galat
    assert.equal(e.message, 'Terlalu banyak permintaan AI. Coba lagi dalam 10 detik.')  // pesan Indonesia
    return true
  })
  assert.equal(db.quotaCalls, 0, 'ditolak sebelum RPC kuota')  // ditolak sebelum RPC kuota
  assert.equal(rows(db, AI_REQUEST_ACTION).length, 3)  // tidak ada baris baru
  assert.deepEqual(db.fromCalls, [])
})

// Kasus: RPC menolak menghasilkan galat yang identik dengan jalur lama (status, code, pesan, extra) untuk keadaan yang sama.
test('RPC denied menghasilkan galat yang identik dengan jalur lama (status, code, pesan, extra) untuk keadaan yang sama', async () => {
  const seedRows = () => ({ application_logs: [...seed(5, 3000), ...seed(1, 20)] }) // jam: 6 baris >= 5, menit: 1
  const viaRpc = new AtomicDb(seedRows())  // jalur RPC atomik
  const legacy = new AtomicDb(seedRows())  // jalur lama (RPC dianggap tidak ada)
  legacy.rateMode = { error: { code: 'PGRST202', message: 'Could not find the function' } }  // galat PGRST202
  const grab = async (db: AtomicDb, call: (g: AiGuardService) => Promise<unknown>) => {  // pembantu: jalankan dan tangkap galatnya
    try {
      await call(guardFor(db))
    } catch (e) {
      return plain(e as AiAccessError)
    }
    throw new Error('harus ditolak')
  }
  assert.deepEqual(await grab(viaRpc, (g) => g.check('u1', '/cv')), await grab(legacy, (g) => g.check('u1', '/cv')))  // galat check sama di kedua jalur
  const action = (g: AiGuardService) => g.checkActionRateLimit('u1', 'ai_request', '/r', undefined, 'Terlalu banyak impor PDF')  // checkActionRateLimit dengan pesan kustom
  const a = await grab(viaRpc, action)
  assert.deepEqual(a, await grab(legacy, action))  // sama di kedua jalur
  assert.equal(a.statusCode, 429)  // 429
  assert.match(a.message, /^Terlalu banyak impor PDF\. Coba lagi dalam \d+ detik\.$/)  // pesan kustom dipakai
})

// Kasus: retry_after_sec dari RPC dibulatkan ke atas, minimal 1, dan 60 bila tidak terbaca.
test('retry_after_sec dari RPC dibulatkan ke atas, minimal 1, dan 60 bila tidak terbaca', async () => {
  for (const [raw, expected] of [[2.2, 3], [0, 1], [-4, 1], [45, 45], [undefined, 60], ['abc', 60]] as const) {  // pasangan (mentah, diharapkan)
    const db = new AtomicDb()  // DB baru
    db.rateMode = { data: { allowed: false, retry_after_sec: raw } }  // RPC menolak dengan nilai mentah
    await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.statusCode === 429 && e.extra.retryAfterSec === expected, String(raw))  // galat 429 dengan retryAfterSec sesuai
  }
})

// Kasus: RPC lolos lalu kuota bulanan habis -> 429 quota_exhausted; slot batas laju sudah terpakai.
test('RPC allowed lalu kuota bulanan habis: 429 quota_exhausted; slot batas laju sudah terpakai (RPC mencatat sebelum kuota diperiksa)', async () => {
  const db = new AtomicDb()
  db.quotaRow = { allowed: false, used: 10, limit_qty: 10, remaining: 0, period: 'monthly' }  // baris kuota habis
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.statusCode === 429 && e.code === 'quota_exhausted')  // ditolak quota_exhausted
  assert.equal(rows(db, AI_REQUEST_ACTION).length, 1)  // slot sudah tercatat oleh RPC
})

// ---- RPC belum ada -> jalur lama -------------------------------------------------------------------------------

// Daftar bentuk galat 'fungsi belum ada' yang harus memicu jalur lama: kode PGRST202, kode 42883, atau hanya pesan.
const MISSING_ERRORS: Array<[string, Err]> = [
  ['PGRST202', { code: 'PGRST202', message: 'Could not find the function public.consume_ai_rate_slot(...) in the schema cache' }],
  ['42883', { code: '42883', message: 'function public.consume_ai_rate_slot(uuid, text, integer, integer, text) does not exist' }],
  ['hanya pesan', { message: 'function public.consume_ai_rate_slot(uuid, text, integer, integer, text) does not exist' }],
]

// Kasus (per bentuk galat): RPC tidak ada -> kembali ke baca-lalu-catat, permintaan dicatat sekali, batas tetap berlaku.
for (const [label, error] of MISSING_ERRORS) {
  test(`RPC tidak ada (${label}): kembali ke baca-lalu-catat, permintaan dicatat sekali, batas tetap berlaku`, async () => {
    const db = new AtomicDb()  // DB baru
    db.rateMode = { error }  // RPC mengembalikan galat tidak ada
    const guard = guardFor(db)  // penjaga
    await guard.check('u1', '/cover-letter')  // lolos lewat jalur lama
    assert.equal(rows(db, AI_REQUEST_ACTION).length, 1)  // tercatat sekali
    assert.deepEqual(db.writes.map((w) => `${w.table}:${w.op}`), ['application_logs:insert'])  // lewat insert biasa
    assert.equal(db.quotaCalls, 1)  // kuota diperiksa
    await guard.checkActionRateLimit('u1', 'ai_regenerate', '/r')  // checkActionRateLimit juga berfungsi
    assert.equal(rows(db, 'ai_regenerate').length, 1)  // satu baris

    const full = new AtomicDb({ application_logs: seed(3, 10) })  // DB dengan batas menit penuh
    full.rateMode = { error }  // RPC tidak ada
    await assert.rejects(guardFor(full).check('u1', '/cv'), (e: any) => e.statusCode === 429 && e.code === 'rate_limited' && e.extra.retryAfterSec === 50)  // jalur lama menolak 429 dengan tunggu 50 detik
    assert.equal(rows(full, AI_REQUEST_ACTION).length, 3)  // tidak ada baris baru
  })
}

// Kasus: peringatan 'RPC tidak ada' dicatat sekali per proses dan tanpa data pengguna (id dan rute rahasia tidak bocor ke log).
test('RPC tidak ada: peringatan dicatat sekali saja per proses dan tanpa data pengguna', async () => {
  const db = new AtomicDb()
  db.rateMode = { error: MISSING_ERRORS[0][1] }  // RPC tidak ada
  const guard = guardFor(db)
  await guard.check('user-rahasia-123', '/cover-letter')  // panggilan pertama
  await guard.check('user-rahasia-123', '/cover-letter')  // panggilan kedua
  await guard.checkActionRateLimit('user-rahasia-123', 'ai_regenerate', '/rute-rahasia')  // panggilan ketiga (aksi lain)
  assert.equal(warn.mock.callCount(), 1)  // peringatan hanya sekali
  const msg = String(warn.mock.calls[0].arguments[0])  // isi peringatan
  assert.match(msg, /consume_ai_rate_slot/)  // menyebut nama fungsi
  assert.doesNotMatch(msg, /user-rahasia-123|rute-rahasia/)  // tidak memuat id pengguna atau rute
  assert.equal(db.rateCalls.length, 3, 'RPC dicoba lagi tiap panggilan, sehingga jalur atomik aktif begitu migrasi ada')  // RPC tetap dicoba tiap panggilan
})

// Kasus: RPC yang awalnya tidak ada lalu muncul -> panggilan berikutnya otomatis memakai jalur atomik.
test('RPC tidak ada lalu muncul: panggilan berikutnya otomatis memakai jalur atomik', async () => {
  const db = new AtomicDb()
  db.rateMode = { error: MISSING_ERRORS[0][1] }  // awalnya tidak ada
  const guard = guardFor(db)
  await guard.check('u1', '/cv')  // jalur lama
  assert.equal(db.writes.length, 1)  // satu insert lewat from()
  db.rateMode = 'atomic'  // migrasi diterapkan: RPC ada
  await guard.check('u1', '/cv')  // panggilan berikutnya
  assert.equal(db.writes.length, 1, 'tidak ada insert lewat from() lagi')  // tidak ada insert tambahan lewat from()
  assert.equal(rows(db, AI_REQUEST_ACTION).length, 2)  // total dua baris
})

// ---- Galat RPC lain: gagal tertutup (503), seperti galat baca di jalur lama ---------------------------------------

// Galat RPC selain 'tidak ada' harus gagal tertutup (503), seperti galat baca di jalur lama.
const OTHER_ERRORS: Array<[string, Err]> = [
  ['timeout', { code: '57014', message: 'canceling statement due to statement timeout' }],
  ['jaringan', { message: 'FetchError: connection reset' }],
  ['izin ditolak', { code: '42501', message: 'permission denied for function consume_ai_rate_slot' }],
  ['argumen tidak sah', { code: '22023', message: 'argumen tidak sah' }],
]

for (const [label, error] of OTHER_ERRORS) {
  // Kasus (per galat): galat RPC lain -> 503 rate_limit_check_failed; tidak diloloskan, tidak jatuh ke jalur lama, kuota tidak diperiksa.
  test(`galat RPC lain (${label}): 503 rate_limit_check_failed, tidak diloloskan, tidak jatuh ke jalur lama, kuota tidak diperiksa`, async () => {
    const db = new AtomicDb()
    db.rateMode = { error }  // RPC galat
    await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => {  // check ditolak
      assert.ok(e instanceof AiAccessError)  // kelas galat
      assert.equal(e.statusCode, 503)  // HTTP 503
      assert.equal(e.code, 'rate_limit_check_failed')  // kode rate_limit_check_failed
      assert.equal(e.message, 'Batas permintaan AI tidak dapat diperiksa sekarang. Coba lagi nanti.')  // pesan Indonesia
      return true
    })
    await assert.rejects(  // checkActionRateLimit juga 503
      guardFor(db).checkActionRateLimit('u1', 'ai_regenerate', '/r'),
      (e: any) => e.statusCode === 503 && e.code === 'rate_limit_check_failed' && e.message === 'Batas permintaan tidak dapat diperiksa sekarang. Coba lagi nanti.',
    )
    assert.equal(db.quotaCalls, 0)  // kuota tidak diperiksa
    assert.deepEqual(db.fromCalls, [])  // tidak memakai from()
    assert.equal(db.rows('application_logs').length, 0)  // tidak ada baris log
    assert.equal(warn.mock.callCount(), 0, 'bukan kasus "fungsi tidak ada"')  // bukan kasus 'fungsi tidak ada'
    assert.equal(errorLog.mock.callCount(), 2)  // galat dicatat dua kali di log
  })
}

// Kasus: jawaban RPC yang bukan bentuk kontrak (null, kosong, larik, allowed bukan boolean) -> 503, tidak diloloskan.
test('jawaban RPC yang bukan bentuk kontrak (null, kosong, larik, allowed bukan boolean): 503, bukan diloloskan', async () => {
  for (const data of [null, undefined, {}, [], [{ allowed: true }], { allowed: 'true' }, 'ok', 1]) {  // berbagai jawaban cacat
    const db = new AtomicDb()
    db.rateMode = { data }  // RPC mengembalikan data cacat
    await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.statusCode === 503 && e.code === 'rate_limit_check_failed', JSON.stringify(data))  // ditolak 503
    assert.equal(db.quotaCalls, 0)  // kuota tidak diperiksa
    assert.equal(db.rows('application_logs').length, 0)  // tidak ada baris log
  }
})

// ---- Ledakan paralel -----------------------------------------------------------------------------------------

// Kasus: ledakan paralel TANPA mutex proses; RPC atomik saja meloloskan tepat sebesar batas (meniru banyak proses).
test('ledakan paralel TANPA mutex proses: RPC atomik saja meloloskan tepat sebesar batas (meniru banyak proses)', async () => {
  const db = new AtomicDb()
  // Satu AiGuardService per permintaan dengan NO_LOCK = tidak ada serialisasi di dalam proses, seperti proses berbeda.
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guardFor(db, NO_LOCK as any).check('u1', '/cover-letter')))  // 20 permintaan paralel
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // lolos tepat 3
  const codes = rejectedCodes(res)  // kode penolakan
  assert.equal(codes.length, BURST - LIMITS.perMinute)  // sisanya ditolak
  assert.ok(codes.every((c) => c === 'rate_limited'))  // semuanya rate_limited
  assert.equal(rows(db, AI_REQUEST_ACTION).length, LIMITS.perMinute)  // hanya 3 baris
  assert.equal(db.rateCalls.length, BURST)  // RPC dipanggil 20 kali
  assert.deepEqual(db.fromCalls, [])  // tanpa from()
})

// Kasus: ledakan paralel dengan mutex proses sebagai lapis kedua: hasil sama; checkActionRateLimit juga.
test('ledakan paralel dengan mutex proses tetap sebagai lapis kedua: hasil sama, checkActionRateLimit juga', async () => {
  const db = new AtomicDb()
  const guard = guardFor(db)  // satu penjaga bersama
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('u1', '/cover-letter')))  // 20 permintaan
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // lolos tepat 3
  assert.ok(rejectedCodes(res).every((c) => c === 'rate_limited'))  // sisanya rate_limited
  assert.equal(rows(db, AI_REQUEST_ACTION).length, LIMITS.perMinute)  // 3 baris

  const res2 = await Promise.allSettled(Array.from({ length: BURST }, () => guardFor(db, NO_LOCK as any).checkActionRateLimit('u1', 'ai_regenerate', '/r')))  // checkActionRateLimit tanpa mutex
  assert.equal(res2.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // lolos tepat 3
  assert.equal(rows(db, 'ai_regenerate').length, LIMITS.perMinute)  // 3 baris ai_regenerate
})

// Kasus: ledakan paralel dari pengguna berbeda: hitungan masing-masing di RPC.
test('ledakan paralel: pengguna berbeda punya hitungan sendiri-sendiri di RPC', async () => {
  const db = new AtomicDb()
  const res = await Promise.allSettled(  // dua pengguna, masing-masing 20 permintaan
    ['a', 'b'].flatMap((u) => Array.from({ length: BURST }, () => guardFor(db, NO_LOCK as any).check(u, '/cv'))),
  )
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute * 2)  // total lolos 6
  assert.equal(rows(db, AI_REQUEST_ACTION, 'a').length, LIMITS.perMinute)  // pengguna a: 3
  assert.equal(rows(db, AI_REQUEST_ACTION, 'b').length, LIMITS.perMinute)  // pengguna b: 3
})
