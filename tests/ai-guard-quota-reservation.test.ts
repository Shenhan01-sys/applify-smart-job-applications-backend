// FILE TES: tests/ai-guard-quota-reservation.test.ts. Menguji reservasi kuota draf AI bulanan: services/ai-guard.service.ts (check dengan opsi reserve, release, inFlightDrafts)
// dan rute api/routes/ai.ts (POST /api/ai/cover-letter). Jenis: tes integrasi tanpa jaringan; DB tiruan QuotaDb menghitung baris 'ai_draft' seperti fungsi SQL get_quota_status.
// Cara menjalankan: `npx tsx --test tests/ai-guard-quota-reservation.test.ts`. Bug yang dicegah: 10 permintaan paralel pada sisa kuota 1 semuanya lolos karena kuota baru berkurang SESUDAH draf selesai.
// Padanan Laravel: Cache::lock plus decrement kuota di awal request, dan increment kembali (rollback) bila gagal.
import { test } from 'node:test'  // test: pendaftar kasus uji
import assert from 'node:assert/strict'  // assert strict
import Fastify from 'fastify'  // Fastify: server uji untuk kasus lewat HTTP
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import { AiGuardService, AiAccessError, AI_DRAFT_ACTION, type AiLimits } from '../services/ai-guard.service.ts'  // penjaga yang diuji, kelas galat, nama aksi draf, tipe batas
import { NO_LOCK } from '../services/keyed-mutex.ts'  // NO_LOCK: mutex kosong untuk membuktikan reservasi aman tanpa mutex
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // layanan pipeline AI (generateCoverLetter dipalsukan di tes HTTP)
import { aiRoutes } from '../api/routes/ai.ts'  // rute AI asli yang dipasang di app uji

/**
 * Reservasi kuota bulanan dalam proses: N permintaan paralel dari satu pengguna pada sisa kuota 1 hanya boleh
 * meloloskan satu. Database tiruan tanpa jaringan; get_quota_status menghitung baris 'ai_draft' seperti migrasi
 * 2026-11-18_ai_draft_quota_backend.sql, jadi sisa kuota baru berkurang saat recordDraft menulis barisnya.
 */

const NOW = new Date('2026-11-26T10:00:00.000Z')  // waktu tetap
const LIMITS: AiLimits = { perMinute: 1000, perHour: 10000 }  // batas laju longgar supaya yang diuji murni kuota bulanan
const BURST = 10  // jumlah permintaan paralel

// DB tiruan kuota: sisa kuota = kuota bulanan dikurangi (pemakaian awal + draf tercatat); kuota baru berkurang saat draf dicatat.
class QuotaDb extends FakeDb {
  constructor(private readonly monthlyQuota: number, private usedBefore = 0) {  // kuota bulanan dan pemakaian sebelumnya lewat konstruktor
    super()
  }
  /** Bila true, insert 'ai_request' (jalur lama) gagal. */  // bila true, insert jalur lama 'ai_request' gagal
  failRequestInsert = false
  from(table: string) {  // timpa from untuk mengatur insert
    const q: any = super.from(table)
    const insert = q.insert.bind(q)  // insert asli
    q.insert = (payload: any) => {  // insert yang bisa dipaksa gagal
      if (this.failRequestInsert && payload?.action === 'ai_request') return Promise.resolve({ data: null, error: { message: 'insert gagal' } })  // simulasi insert gagal
      return insert({ created_at: NOW.toISOString(), ...payload })  // insert normal dengan cap waktu tetap
    }
    return q
  }
  get drafts() {  // jumlah draf yang sudah tercatat
    return this.rows('application_logs').filter((r) => r.action === AI_DRAFT_ACTION).length  // hitung baris ai_draft
  }
  async rpc(fn: string, _args: any) {  // rpc palsu
    await new Promise((r) => setImmediate(r)) // seperti jaringan: giliran dilepas
    if (fn === 'consume_ai_rate_slot') return { data: { allowed: true }, error: null }  // slot batas laju: selalu diizinkan
    const used = this.usedBefore + this.drafts  // terpakai = pemakaian awal + draf tercatat
    return { data: [{ allowed: used < this.monthlyQuota, used, limit_qty: this.monthlyQuota, remaining: Math.max(0, this.monthlyQuota - used) }], error: null }  // meniru get_quota_status: allowed bila terpakai masih di bawah kuota
  }
}

// Pembantu: kode galat dari hasil Promise.allSettled yang ditolak.
const codes = (res: PromiseSettledResult<unknown>[]) =>
  res.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as AiAccessError).code)

// Kasus: BURST permintaan paralel pada sisa kuota 1 -> tepat 1 lolos, sisanya 429 quota_exhausted (reservasi menahan satu slot).
test('check reserve: BURST paralel pada sisa 1 -> tepat 1 lolos, sisanya 429 quota_exhausted', async () => {
  const db = new QuotaDb(5, 4) // sisa 1
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)  // penjaga dengan mutex bawaan
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('u1', '/cover-letter', { reserve: true })))  // 10 permintaan paralel dengan reserve
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1)  // tepat satu lolos
  assert.deepEqual(codes(res), Array(BURST - 1).fill('quota_exhausted'))  // sisanya quota_exhausted
  assert.equal(guard.inFlightDrafts('u1'), 1)  // satu draf sedang berjalan (ditahan)
  const first = res.find((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')!  // ambil hasil yang lolos
  first.value.release()  // lepaskan reservasi
  assert.equal(guard.inFlightDrafts('u1'), 0)  // tidak ada lagi yang ditahan
})

// Kasus: tetap tepat 1 tanpa mutex, karena reservasi sendiri atomik (tidak ada await antara memeriksa dan menahan).
test('check reserve: tetap tepat 1 walau tanpa mutex (reservasi sendiri atomik, tanpa await antara periksa dan tahan)', async () => {
  const db = new QuotaDb(5, 4)
  const guard = new AiGuardService(db as any, LIMITS, () => NOW, NO_LOCK)  // NO_LOCK: tanpa mutex proses
  const res = await Promise.allSettled(Array.from({ length: BURST }, () => guard.check('u1', '/cover-letter', { reserve: true })))  // 10 permintaan paralel
  // Semua permintaan membaca get_quota_status lebih dulu (sisa 1 untuk semuanya). Perbandingan memakai hitungan
  // reservasi terkini dan hitungan naik tanpa await sesudahnya, jadi hanya jawaban pertama yang lolos.
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1)  // hanya jawaban pertama yang lolos
  assert.deepEqual(codes(res), Array(BURST - 1).fill('quota_exhausted'))  // sisanya quota_exhausted
})

// Kasus: galat kuota karena draf sedang berjalan berbentuk sama dengan kuota habis biasa, dan angkanya konsisten dengan pesannya.
test('galat kuota karena draf berjalan: bentuk sama dengan kuota habis biasa, angka konsisten dengan pesannya', async () => {
  const db = new QuotaDb(5, 4)
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  await guard.check('u1', '/cover-letter', { reserve: true })  // satu draf menahan sisa kuota
  await assert.rejects(guard.check('u1', '/cover-letter', { reserve: true }), (e: any) => {  // permintaan kedua harus ditolak
    assert.ok(e instanceof AiAccessError)  // kelas galat akses
    assert.equal(e.statusCode, 429)  // HTTP 429
    assert.equal(e.code, 'quota_exhausted')  // kode quota_exhausted
    assert.deepEqual(e.extra.quota, { quota: 5, used: 5, remaining: 0, allowed: false })  // ringkasan kuota: terpakai 5 dari 5
    assert.deepEqual(Object.keys(e.extra).sort(), ['quota'])  // extra hanya berisi quota
    assert.match(e.message, /habis \(5 dari 5 terpakai\)/)  // pesan menyebut angka yang sama
    return true
  })
})

// Kasus: check tanpa reserve ikut menghitung draf yang sedang berjalan, tetapi tidak menahan kuota sendiri.
test('check tanpa reserve ikut menghitung draf yang sedang berjalan, tetapi tidak menahan kuota', async () => {
  const db = new QuotaDb(5, 4)
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  const held = await guard.check('u1', '/cover-letter', { reserve: true })  // satu draf ditahan
  await assert.rejects(guard.check('u1', '/cv'), (e: any) => e.code === 'quota_exhausted')  // pemeriksaan biasa ditolak karena sisa 0
  assert.equal(guard.inFlightDrafts('u1'), 1, 'check tanpa reserve tidak menambah hitungan')  // pemeriksaan biasa tidak menambah hitungan reservasi
  held.release()  // lepas yang ditahan
  const plain = await guard.check('u1', '/cv')  // sekarang pemeriksaan biasa lolos
  plain.release() // tanpa reserve: pelepas tidak berbuat apa-apa
  assert.equal(guard.inFlightDrafts('u1'), 0)
})

// Kasus: release idempoten (dua kali tidak mengurangi dua kali), hanya melepas giliran pengguna itu, dan kunci dibersihkan saat 0.
test('release: idempoten, melepas giliran pengguna itu saja, dan kunci dibersihkan di 0', async () => {
  const db = new QuotaDb(5, 0)
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  const a = await guard.check('u1', '/cover-letter', { reserve: true })  // dua reservasi u1
  const b = await guard.check('u1', '/cover-letter', { reserve: true })
  const other = await guard.check('u2', '/cover-letter', { reserve: true })  // satu reservasi u2
  assert.equal(guard.inFlightDrafts('u1'), 2)  // u1 menahan 2
  a.release()  // lepas a
  a.release() // kedua kali tidak boleh mengurangi reservasi b
  assert.equal(guard.inFlightDrafts('u1'), 1)  // u1 menahan 1
  b.release()
  assert.equal(guard.inFlightDrafts('u1'), 0)  // u1 menahan 0
  assert.equal(guard.inFlightDrafts('u2'), 1)  // u2 tidak terpengaruh
  other.release()
  assert.equal((guard as any).inFlight.size, 0)  // peta internal kosong (tidak bocor memori)
})

// Kasus: bila pencatatan jalur lama gagal (503), reservasi dilepas dan tidak bocor.
test('check reserve: pencatatan jalur lama gagal (503) -> reservasi dilepas, tidak bocor', async () => {
  const db = new QuotaDb(5, 0)
  db.failRequestInsert = true  // insert ai_request akan gagal
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  // Paksa jalur lama (RPC batas laju belum ada) supaya insert 'ai_request' dijalankan.
  const rpc = db.rpc.bind(db)
  db.rpc = async (fn: string, args: any) =>
    fn === 'consume_ai_rate_slot' ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } } : rpc(fn, args)  // galat PGRST202 untuk consume_ai_rate_slot
  await assert.rejects(guard.check('u1', '/cover-letter', { reserve: true }), (e: any) => e.code === 'rate_limit_check_failed')  // ditolak dengan rate_limit_check_failed
  assert.equal(guard.inFlightDrafts('u1'), 0)  // reservasi sudah dilepas
})

// ---- Lewat HTTP: rute /api/ai/cover-letter dengan penjaga asli ----

const original = aiPipelineService.generateCoverLetter  // pipeline asli, disimpan untuk dipulihkan
const sleepTick = () => new Promise((r) => setImmediate(r))  // pembantu: menunggu satu giliran event loop

// Pembuat app Fastify uji: hook auth palsu (pengguna u1) dan rute AI asli dengan penjaga yang diberikan.
async function buildApp(guard: AiGuardService) {
  const app = Fastify()
  app.addHook('preHandler', async (req) => {
    ;(req as any).user = { id: 'u1' }  // pengguna login palsu
  })
  await app.register(aiRoutes, { prefix: '/api/ai', guard })
  return app
}

const body = { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {} }  // badan permintaan contoh

// Kasus HTTP: 10 permintaan paralel pada sisa 1 -> pipeline dipanggil sekali, satu 200, sisanya 429 identik.
test('POST /cover-letter: BURST paralel pada sisa 1 -> pipeline dipanggil sekali, satu 200, sisanya 429 identik', async () => {
  const db = new QuotaDb(5, 4)  // DB sisa kuota 1
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  const app = await buildApp(guard)
  let calls = 0  // penghitung panggilan pipeline
  let openGate!: () => void  // pintu penahan: generasi tidak selesai sebelum dibuka
  const gate = new Promise<void>((r) => (openGate = r))  // pembuat promise untuk pintu
  ;(aiPipelineService as any).generateCoverLetter = async () => {  // ganti pipeline dengan tiruan yang menunggu pintu
    calls++  // hitung panggilan
    await gate  // tahan sampai pintu dibuka
    return { text: 'Surat', warnings: [], language: 'id', model: 'm' }  // hasil palsu
  }
  try {  // try/finally agar pipeline asli dipulihkan
    let settled = 0  // penghitung permintaan yang sudah dijawab
    const reqs = Array.from({ length: BURST }, () =>  // kirim 10 permintaan paralel
      app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: body }).then((r) => {  // hitung yang sudah dijawab
        settled++
        return r
      }),
    )
    // Tahan generasi sampai semua permintaan lain sudah dijawab, supaya terbukti ditolak saat yang satu berjalan.
    for (let i = 0; i < 200 && settled < BURST - 1; i++) await sleepTick()  // tunggu sampai 9 ditolak selagi satu masih menghasilkan
    assert.equal(settled, BURST - 1, 'sembilan permintaan ditolak selagi satu masih menghasilkan')  // sembilan ditolak, satu masih jalan
    assert.equal(guard.inFlightDrafts('u1'), 1)  // reservasi ditahan satu
    openGate()  // buka pintu: yang satu selesai
    const res = await Promise.all(reqs)  // kumpulkan semua jawaban
    assert.equal(calls, 1)  // pipeline hanya dipanggil sekali
    const ok = res.filter((r) => r.statusCode === 200)  // yang sukses
    const rejected = res.filter((r) => r.statusCode === 429)  // yang ditolak
    assert.equal(ok.length, 1)  // satu 200
    assert.equal(rejected.length, BURST - 1)  // sembilan 429
    const first = rejected[0].json()  // contoh badan penolakan
    assert.equal(first.success, false)  // success=false
    assert.equal(first.code, 'quota_exhausted')  // kode quota_exhausted
    assert.deepEqual(Object.keys(first).sort(), ['code', 'error', 'quota', 'success'])  // bentuk badan penolakan tetap
    for (const r of rejected) assert.deepEqual(r.json(), first)  // semua penolakan identik
    assert.equal(db.drafts, 1, 'tepat satu draf dicatat')  // tepat satu draf dicatat
    assert.equal(guard.inFlightDrafts('u1'), 0, 'reservasi dilepas sesudah selesai')  // reservasi dilepas sesudah selesai
  } finally {
    aiPipelineService.generateCoverLetter = original  // pulihkan pipeline asli
    await app.close()  // tutup server uji
  }
})

// Kasus HTTP: pipeline melempar galat -> reservasi dilepas dan kuota tidak terpakai, permintaan berikutnya lolos; sesudah itu kuota habis.
test('POST /cover-letter: pipeline melempar galat -> reservasi dilepas dan kuota tidak terpakai, permintaan berikutnya lolos', async () => {
  const db = new QuotaDb(5, 4)  // sisa kuota 1
  const guard = new AiGuardService(db as any, LIMITS, () => NOW)
  const app = await buildApp(guard)
  let mode: 'throw' | 'ok' = 'throw'  // mode pipeline: galat dulu, lalu berhasil
  ;(aiPipelineService as any).generateCoverLetter = async () => {  // ganti pipeline dengan tiruan
    if (mode === 'throw') throw new Error('AI generation failed')  // gagal pada mode throw
    return { text: 'Surat', warnings: [], language: 'id', model: 'm' }
  }
  try {
    const failed = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: body })  // permintaan pertama
    assert.equal(failed.statusCode, 500)  // 500 karena pipeline gagal
    assert.equal(guard.inFlightDrafts('u1'), 0, 'dilepas walau pipeline melempar')  // reservasi dilepas walau gagal
    assert.equal(db.drafts, 0)  // tidak ada draf tercatat (kuota tidak terpakai)
    mode = 'ok'  // beralih ke mode berhasil
    const retry = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: body })  // coba lagi
    assert.equal(retry.statusCode, 200)  // sukses 200
    assert.equal(db.drafts, 1)  // satu draf tercatat
    assert.equal(guard.inFlightDrafts('u1'), 0)  // reservasi bersih
    const after = await app.inject({ method: 'POST', url: '/api/ai/cover-letter', payload: body })  // permintaan ketiga
    assert.equal(after.statusCode, 429)  // kuota sudah habis: 429
    assert.equal(after.json().code, 'quota_exhausted')  // kode quota_exhausted
  } finally {
    aiPipelineService.generateCoverLetter = original  // pulihkan pipeline asli
    await app.close()
  }
})
