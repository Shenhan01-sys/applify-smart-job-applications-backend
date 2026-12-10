// FILE TES: tests/ai-guard-concurrency.test.ts. Menguji balapan periksa-lalu-catat pada batas laju AI: services/ai-guard.service.ts (AiGuardService.check, checkActionRateLimit) dan services/keyed-mutex.ts (KeyedMutex).
// Jenis: tes unit/konkurensi memakai FakeDb (DB palsu di tests/helpers/fakeDb.ts), tanpa jaringan. Cara menjalankan: `npx tsx --test tests/ai-guard-concurrency.test.ts`.
// Konsep: tanpa kunci, 20 permintaan paralel semuanya MEMBACA hitungan (0) sebelum ada yang MENULIS, sehingga semua lolos (race condition). Dengan mutex per pengguna, hanya sebanyak batas yang lolos.
// Padanan Laravel: RateLimiter::attempt atau Cache::lock('user:1')->block() agar pengecekan dan pencatatan tidak terselip.
import { test } from 'node:test'  // test: pendaftar kasus uji
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory (padanan sqlite memori)
import { AiGuardService, AiAccessError, AI_REQUEST_ACTION, type AiLimits } from '../services/ai-guard.service.ts'  // penjaga yang diuji, kelas galat akses, nama aksi log, tipe batas
import { KeyedMutex, NO_LOCK } from '../services/keyed-mutex.ts'  // mutex per kunci, dan NO_LOCK (versi tanpa kunci untuk membuktikan balapan)

/**
 * Balapan periksa-lalu-catat pada batas laju AI: N permintaan paralel dari satu pengguna tidak boleh meloloskan
 * lebih dari batas. Database tiruan (FakeDb) tanpa jaringan; tiap panggilan database melepas giliran ke event loop
 * seperti panggilan sungguhan, jadi semua pembacaan terjadi sebelum satu pun penulisan bila tidak ada kunci.
 */

const NOW = new Date('2026-11-26T10:00:00.000Z')  // waktu tetap agar hitungan per menit deterministik
const LIMITS: AiLimits = { perMinute: 3, perHour: 5 }  // batas: 3 per menit, 5 per jam
const BURST = 20  // jumlah permintaan paralel (jauh di atas batas)

// DB tiruan yang menyimulasikan jaringan: tiap panggilan rpc melepas giliran ke event loop, bisa ditahan, dan bisa dipaksa galat sekali.
class RaceDb extends FakeDb {
  /** Bila diisi, rpc() menunggu promise ini (untuk menahan satu pengguna di tengah pemeriksaan). */
  hold: Promise<void> | null = null  // promise penahan: rpc milik pengguna tertentu menunggu ini
  holdUser: string | null = null  // pengguna yang ditahan
  /** Jawaban galat untuk satu panggilan rpc berikutnya saja. */
  rpcFailOnce = false  // bila true, rpc berikutnya galat satu kali
  from(table: string) {  // timpa from: insert ke tabel diberi created_at tetap
    const q: any = super.from(table)  // ambil query builder asli
    const insert = q.insert.bind(q)  // simpan insert asli
    const stamp = (r: any) => ({ created_at: NOW.toISOString(), ...r })  // pemberi cap waktu
    q.insert = (payload: any) => insert(Array.isArray(payload) ? payload.map(stamp) : stamp(payload))  // insert baru menambah created_at (baris tunggal atau array)
    return q
  }
  async rpc(fn: string, args: any) {  // rpc palsu
    // Berkas ini menguji mutex proses pada jalur lama; jalur RPC atomik ada di ai-guard-rpc.test.ts.
    if (fn === 'consume_ai_rate_slot') return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }  // jalur RPC atomik dibuat tidak tersedia, supaya yang diuji jalur mutex lama
    if (this.hold && args.p_user_id === this.holdUser) await this.hold  // tahan pengguna tertentu sampai hold selesai
    await new Promise((r) => setImmediate(r)) // seperti jaringan: giliran dilepas
    if (this.rpcFailOnce) {  // galat sekali bila diminta
      this.rpcFailOnce = false
      return { data: null, error: { message: 'connection reset' } }  // simulasi koneksi putus
    }
    return { data: [{ allowed: true, used: 0, limit_qty: 100, remaining: 100 }], error: null }  // jawaban rpc normal: diizinkan
  }
}

// Pembantu: baris application_logs milik pengguna dengan aksi tertentu (jumlahnya = permintaan yang tercatat).
const rows = (db: FakeDb, action: string, userId = 'u1') => db.rows('application_logs').filter((r) => r.user_id === userId && r.action === action)
// Pembantu: ambil kode galat dari hasil Promise.allSettled yang ditolak.
const rejectedCodes = (res: PromiseSettledResult<unknown>[]) =>
  res.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as AiAccessError).code)

// Kasus: TANPA kunci, ledakan paralel melampaui batas (bukti balapan pada DB tiruan).
test('check: tanpa kunci, ledakan paralel melampaui batas (bukti balapan pada database tiruan)', async () => {
  const db = new RaceDb()  // DB tiruan
  const guard = new AiGuardService(db as any, LIMITS, () => NOW, NO_LOCK)  // penjaga dengan NO_LOCK: tanpa mutex
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('u1', '/cover-letter')))  // 20 permintaan paralel dari satu pengguna
  const passed = res.filter((r) => r.status === 'fulfilled').length  // hitung yang lolos
  assert.ok(passed > LIMITS.perMinute, `tanpa kunci harus lolos lebih dari ${LIMITS.perMinute}, dapat ${passed}`)  // lolos lebih banyak dari batas per menit: bukti balapan
  assert.equal(rows(db, AI_REQUEST_ACTION).length, passed)  // log yang tercatat sama dengan yang lolos
})

// Kasus: DENGAN kunci, ledakan paralel meloloskan tepat sebesar batas; sisanya ditolak 429 rate_limited.
test('check: dengan kunci, ledakan paralel meloloskan tepat sebesar batas dan sisanya 429 rate_limited', async () => {
  const db = new RaceDb()  // DB tiruan
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)  // penjaga dengan mutex bawaan
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('u1', '/cover-letter')))  // 20 permintaan paralel
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // yang lolos tepat 3
  const codes = rejectedCodes(res)  // kode penolakan
  assert.equal(codes.length, BURST - LIMITS.perMinute)  // sisanya ditolak
  assert.ok(codes.every((c) => c === 'rate_limited'))  // semuanya rate_limited
  assert.equal(rows(db, AI_REQUEST_ACTION).length, LIMITS.perMinute)  // hanya 3 log tercatat
})

// Kasus: checkActionRateLimit (batas per aksi, misal ai_regenerate): tanpa kunci melampaui batas, dengan kunci tepat sebesar batas.
test('checkActionRateLimit: tanpa kunci melampaui batas, dengan kunci tepat sebesar batas', async () => {
  const open = new RaceDb()  // DB tiruan untuk skenario tanpa kunci
  const resOpen = await Promise.allSettled(  // tiap permintaan memakai penjaga baru tanpa kunci
    Array.from({ length: BURST }, () => new AiGuardService(open as any, LIMITS, () => NOW, NO_LOCK).checkActionRateLimit('u1', 'ai_regenerate', '/r')),
  )
  assert.ok(resOpen.filter((r) => r.status === 'fulfilled').length > LIMITS.perMinute)  // lolos lebih banyak dari batas

  const db = new RaceDb()  // DB tiruan untuk skenario dengan kunci
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)  // penjaga dengan mutex bersama
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.checkActionRateLimit('u1', 'ai_regenerate', '/r')))  // 20 permintaan paralel
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // tepat sebesar batas
  assert.ok(rejectedCodes(res).every((c) => c === 'rate_limited'))  // sisanya rate_limited
  assert.equal(rows(db, 'ai_regenerate').length, LIMITS.perMinute)  // log aksi tercatat sebesar batas
})

// Kasus: kunci dipakai bersama oleh banyak instance AiGuardService (rute AI, approval, impor di satu proses), bukan per instance.
test('kunci dipakai bersama oleh beberapa AiGuardService (rute AI, approval, impor memakai satu proses)', async () => {
  const db = new RaceDb()  // satu DB
  const res = await Promise.allSettled(  // tiap permintaan membuat penjaga baru
    Array.from({ length: BURST }, () => new AiGuardService(db as any, LIMITS, () => NOW).check('u1', '/cv')),
  )
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute)  // tetap tepat sebesar batas: mutex bersifat global per proses
})

// Kasus: pengguna berbeda tidak saling menunggu dan tidak berbagi hitungan.
test('pengguna berbeda tidak saling menunggu dan tidak berbagi hitungan', async () => {
  const db = new RaceDb()  // DB tiruan
  let release!: () => void  // fungsi untuk melepas penahan
  db.hold = new Promise<void>((r) => (release = r))  // tahan rpc pengguna 'slow'
  db.holdUser = 'slow'  // yang ditahan hanya 'slow'
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)  // penjaga dengan mutex

  const slow = guard.check('slow', '/cv') // tertahan di rpc sambil memegang kunci 'slow'
  const fast = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('fast', '/cv')))  // pengguna 'fast' meledak paralel
  assert.equal(fast.filter((r) => r.status === 'fulfilled').length, LIMITS.perMinute) // selesai walau 'slow' belum
  assert.equal(rows(db, AI_REQUEST_ACTION, 'slow').length, 0)  // 'slow' belum mencatat apa pun

  release()  // lepas penahan
  await slow  // tunggu 'slow' selesai
  assert.equal(rows(db, AI_REQUEST_ACTION, 'slow').length, 1)  // sekarang tercatat satu
})

// Kasus: galat di tengah pemeriksaan melepas kunci, jadi permintaan berikutnya tetap jalan (tidak menggantung).
test('galat di tengah pemeriksaan melepas kunci: permintaan berikutnya tetap jalan', async () => {
  const db = new RaceDb()  // DB tiruan
  db.rpcFailOnce = true  // rpc pertama akan galat
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  const [a, b] = await Promise.allSettled([guard.check('u1', '/cv'), guard.check('u1', '/cv')])  // dua permintaan berurutan pada kunci yang sama
  assert.equal(a.status, 'rejected')  // yang pertama ditolak
  assert.equal((a as PromiseRejectedResult).reason.code, 'quota_check_failed')  // dengan kode quota_check_failed
  assert.equal(b.status, 'fulfilled')  // yang kedua tetap berhasil
  assert.equal(rows(db, AI_REQUEST_ACTION).length, 1)  // hanya satu log tercatat
})

// Kasus: KeyedMutex: kunci sama berjalan berurutan, kunci beda bebas, entri dibersihkan; galat tidak mengunci selamanya.
test('KeyedMutex: kunci sama berjalan berurutan, kunci beda bebas, entri dibersihkan', async () => {
  const m = new KeyedMutex()  // mutex baru
  const log: string[] = []  // log urutan kejadian
  const task = (name: string, ms: number) => async () => {  // pembuat tugas: mulai, tunggu ms, selesai
    log.push(`mulai ${name}`)
    await new Promise((r) => setTimeout(r, ms))
    log.push(`selesai ${name}`)
    return name
  }
  const out = await Promise.all([m.run('k', task('a', 15)), m.run('k', task('b', 1)), m.run('lain', task('c', 1))])  // tugas a dan b pada kunci 'k', c pada kunci 'lain'
  assert.deepEqual(out, ['a', 'b', 'c'])  // hasil sesuai urutan masuk
  assert.ok(log.indexOf('selesai a') < log.indexOf('mulai b'), 'b menunggu a')  // b menunggu a selesai
  assert.ok(log.indexOf('mulai c') < log.indexOf('selesai a'), 'kunci lain tidak menunggu a')  // c (kunci lain) mulai sebelum a selesai
  assert.equal(m.size, 0)  // tidak ada entri tersisa (tidak bocor memori)

  await assert.rejects(m.run('k', async () => { throw new Error('x') }), /x/)  // tugas yang melempar galat
  assert.equal(await m.run('k', async () => 'ok'), 'ok')  // kunci dilepas: tugas berikutnya jalan
  assert.equal(m.size, 0)  // bersih lagi
})
