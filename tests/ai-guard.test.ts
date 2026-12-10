// FILE TES: tests/ai-guard.test.ts. Menguji penjaga akses AI: services/ai-guard.service.ts (AiGuardService.check, recordDraft, aiLimitsFromEnv), services/quota-status.ts (parseQuotaStatus)
// dan rute api/routes/ai.ts (semua rute di bawah /api/ai) yang harus menolak pengguna berkuota habis atau melewati batas laju SEBELUM pipeline AI dipanggil.
// Jenis: tes unit dan integrasi (Fastify app.inject); DB dan pipeline AI tiruan, tanpa jaringan. Cara menjalankan: `npx tsx --test tests/ai-guard.test.ts`.
// Padanan Laravel: middleware throttle + pengecekan kuota langganan, diuji dengan feature test dan Http::fake.
import { test, beforeEach, afterEach } from 'node:test'  // test dan hook bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify untuk kasus lewat rute
import { readFileSync } from 'node:fs'  // readFileSync: membaca migrasi SQL sebagai teks
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu in-memory
import { AiGuardService, AiAccessError, AI_DRAFT_ACTION, aiLimitsFromEnv, DEFAULT_AI_LIMITS, type AiLimits } from '../services/ai-guard.service.ts'  // penjaga, kelas galat, nama aksi draf, pembaca batas dari env, batas bawaan
import { parseQuotaStatus, DEFAULT_MONTHLY_QUOTA } from '../services/quota-status.ts'  // pembaca jawaban RPC kuota dan kuota bawaan
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // pipeline AI asli (fungsinya dipalsukan di tes rute)
import { formAutofillService } from '../services/form-autofill.service.ts'  // layanan isian formulir (fillField dipalsukan)
import { aiRoutes } from '../api/routes/ai.ts'  // rute AI asli

/**
 * /api/ai/* menolak pengguna yang kuota draf bulanannya habis atau yang melewati batas laju, SEBELUM pipeline
 * AI dipanggil. Database dan pipeline sepenuhnya tiruan; tidak ada panggilan jaringan.
 */

const NOW = new Date('2026-11-18T10:00:00.000Z')  // waktu tetap
const NOW_MS = NOW.getTime()
const ago = (sec: number) => new Date(NOW_MS - sec * 1000).toISOString()  // pembuat cap waktu N detik lalu
const LIMITS: AiLimits = { perMinute: 3, perHour: 5 }  // batas uji: 3 per menit, 5 per jam

type RpcResult = { data: any; error: { message: string } | null }

// DB tiruan: FakeDb ditambah rpc get_quota_status (baris kuota bisa diatur, galat bisa dipaksa) dan insert berstempel waktu tetap.
/** FakeDb + rpc() tiruan untuk get_quota_status. */
class GuardDb extends FakeDb {
  rpcCalls: Array<{ fn: string; args: any }> = []  // rekaman panggilan RPC kuota
  quotaRow: any = { allowed: true, used: 2, limit_qty: 10, remaining: 8, period: 'monthly' }  // baris kuota palsu: 2 dari 10 terpakai
  rpcError: string | null = null  // pesan galat RPC bila dipaksa
  /** Seperti default now() di database: baris baru bertanda waktu NOW (jam tiruan yang dipakai penjaga). */
  from(table: string) {
    const q: any = super.from(table)  // query builder asli
    const insert = q.insert.bind(q)  // insert asli
    const stamp = (r: any) => ({ created_at: NOW.toISOString(), ...r })  // pemberi cap waktu
    q.insert = (payload: any) => insert(Array.isArray(payload) ? payload.map(stamp) : stamp(payload))  // insert dengan cap waktu tetap
    return q
  }
  // Panggilan consume_ai_rate_slot dipisah dari rpcCalls.
  /** Panggilan consume_ai_rate_slot dipisah dari rpcCalls (yang hanya melacak RPC kuota). */
  rateRpcCalls = 0
  async rpc(fn: string, args: any): Promise<RpcResult> {
    // Tes di file ini menjalankan jalur lama (baca-lalu-catat); jalur RPC atomik diuji di ai-guard-rpc.test.ts.
    if (fn === 'consume_ai_rate_slot') {  // RPC batas laju dianggap belum ada
      this.rateRpcCalls++
      return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.consume_ai_rate_slot in the schema cache' } }
    }
    this.rpcCalls.push({ fn, args })  // catat RPC kuota
    if (this.rpcError) return { data: null, error: { message: this.rpcError } }  // galat RPC bila dipaksa
    return { data: [this.quotaRow], error: null }  // jawaban RPC kuota
  }
}

// Pembantu: baris log ai_request milik pengguna.
const aiRequests = (db: FakeDb, userId = 'u1') => db.rows('application_logs').filter((r) => r.user_id === userId && r.action === 'ai_request')
// Pembantu: membuat N baris ai_request fiktif sekian detik lalu.
const seedRequests = (n: number, secondsAgo: number, userId = 'u1') =>
  Array.from({ length: n }, () => ({ user_id: userId, action: 'ai_request', status: 'success', created_at: ago(secondsAgo) }))

// Pembantu: penjaga dengan DB tiruan dan jam tetap.
const guardFor = (db: GuardDb, limits = LIMITS) => new AiGuardService(db as any, limits, () => NOW)

// ---- parseQuotaStatus: salinan logika Edge Function, vektor uji yang sama dengan frontend ----------------------

// Kasus: parseQuotaStatus menerjemahkan jawaban RPC (array satu baris, objek tunggal, kosong, angka salah) menjadi ringkasan kuota; sama dengan Edge Function.
test('parseQuotaStatus: array satu baris (bentuk RPC), habis, objek tunggal, kosong, angka salah', () => {
  assert.deepEqual(parseQuotaStatus([{ allowed: true, used: 3, limit_qty: 10, remaining: 7, period: 'monthly' }]), { quota: 10, used: 3, remaining: 7, allowed: true })  // bentuk RPC: array satu baris
  const full = parseQuotaStatus([{ allowed: false, used: 10, limit_qty: 10, remaining: 0 }])  // kuota habis
  assert.equal(full.remaining, 0)  // sisa 0
  assert.equal(full.allowed, false)  // tidak diizinkan
  assert.deepEqual(parseQuotaStatus({ used: 4, limit_qty: 20 }), { quota: 20, used: 4, remaining: 16, allowed: true })  // objek tunggal: sisa dihitung
  assert.deepEqual(parseQuotaStatus({ used: 25, limit_qty: 20 }), { quota: 20, used: 25, remaining: 0, allowed: false })  // terpakai melebihi kuota: sisa 0, tidak diizinkan
  const fresh = { quota: DEFAULT_MONTHLY_QUOTA, used: 0, remaining: DEFAULT_MONTHLY_QUOTA, allowed: true }  // nilai bawaan untuk jawaban kosong
  for (const raw of [null, undefined, [], 'x', 42]) assert.deepEqual(parseQuotaStatus(raw), fresh)  // semua input kosong atau aneh memberi nilai bawaan
  assert.deepEqual(parseQuotaStatus([{ used: -5, limit_qty: '20', remaining: 'abc' }]), { quota: 20, used: 0, remaining: 20, allowed: true })  // angka negatif atau teks diperbaiki
  assert.equal(DEFAULT_MONTHLY_QUOTA, 10)  // kuota bawaan 10
})

// ---- AiGuardService -------------------------------------------------------------------------------------------

// Kasus: kuota tersisa dan di bawah batas laju -> lolos; RPC get_quota_status dipanggil untuk pengguna itu; permintaan dicatat.
test('check: kuota tersisa dan di bawah batas laju -> lolos, RPC get_quota_status dipanggil untuk pengguna itu, permintaan dicatat', async () => {
  const db = new GuardDb()  // DB baru
  const { quota } = await guardFor(db).check('u1', '/cover-letter')  // jalankan penjaga
  assert.deepEqual(quota, { quota: 10, used: 2, remaining: 8, allowed: true })  // ringkasan kuota benar
  assert.deepEqual(db.rpcCalls, [{ fn: 'get_quota_status', args: { p_user_id: 'u1' } }])  // RPC kuota dipanggil sekali dengan id pengguna
  assert.equal(aiRequests(db).length, 1)  // satu baris ai_request tercatat
  assert.equal(aiRequests(db)[0].details.route, '/cover-letter')  // rute tercatat di details
})

// Kasus: kuota bulanan habis -> 429 quota_exhausted dengan angka kuota, dan permintaan tidak dicatat.
test('check: kuota bulanan habis -> 429 quota_exhausted dengan angka kuota, dan permintaan tidak dicatat', async () => {
  const db = new GuardDb()
  db.quotaRow = { allowed: false, used: 10, limit_qty: 10, remaining: 0, period: 'monthly' }  // baris kuota habis
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => {  // harus ditolak
    assert.ok(e instanceof AiAccessError)  // kelas galat akses
    assert.equal(e.statusCode, 429)  // HTTP 429
    assert.equal(e.code, 'quota_exhausted')  // kode quota_exhausted
    assert.match(e.message, /habis \(10 dari 10 terpakai\)/)  // pesan menyebut 10 dari 10
    assert.deepEqual(e.extra.quota, { quota: 10, used: 10, remaining: 0, allowed: false })  // ringkasan kuota ikut galat
    return true
  })
  assert.equal(aiRequests(db).length, 0)  // tidak ada baris tercatat
})

// Kasus: sisa kuota 1 masih lolos; sisa 0 walau allowed true dari RPC tetap ditolak (remaining yang menentukan).
test('check: sisa kuota 1 masih lolos; sisa 0 dengan allowed true dari RPC tetap ditolak (remaining yang menentukan, seperti Edge Function)', async () => {
  const db = new GuardDb()
  db.quotaRow = { allowed: true, used: 9, limit_qty: 10, remaining: 1 }  // sisa 1
  await guardFor(db).check('u1', '/cv')
  db.quotaRow = { allowed: true, used: 10, limit_qty: 10, remaining: 0 }  // sisa 0 tetapi allowed true
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.code === 'quota_exhausted')  // ditolak quota_exhausted
})

// Kasus: galat RPC kuota -> 503 quota_check_failed (ditolak, bukan diloloskan = fail-closed).
test('check: galat RPC kuota -> 503 quota_check_failed (ditolak, bukan diloloskan)', async () => {
  const db = new GuardDb()
  db.rpcError = 'connection reset'  // simulasi koneksi putus
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.statusCode === 503 && e.code === 'quota_check_failed')  // 503 dengan kode quota_check_failed
  assert.equal(aiRequests(db).length, 0)  // tidak ada baris tercatat
})

// Kasus: batas per menit tercapai -> 429 rate_limited dengan retryAfterSec dari permintaan tertua di jendela.
test('check: batas per menit tercapai -> 429 rate_limited dengan retryAfterSec dari permintaan tertua di jendela', async () => {
  const db = new GuardDb({ application_logs: [...seedRequests(1, 50), ...seedRequests(1, 30), ...seedRequests(1, 10)] })  // tiga permintaan 50, 30, 10 detik lalu
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => {  // harus ditolak
    assert.equal(e.statusCode, 429)  // HTTP 429
    assert.equal(e.code, 'rate_limited')  // kode rate_limited
    // slot bebas saat permintaan terlama (50 detik lalu) keluar dari jendela 60 detik: 10 detik lagi
    assert.equal(e.extra.retryAfterSec, 10)  // tunggu 10 detik
    assert.match(e.message, /Coba lagi dalam 10 detik/)  // pesan memuat waktu tunggu
    return true
  })
  assert.equal(db.rpcCalls.length, 0, 'ditolak sebelum RPC kuota')  // ditolak sebelum RPC kuota
  assert.equal(aiRequests(db).length, 3, 'permintaan yang ditolak tidak dicatat')  // permintaan ditolak tidak dicatat
})

// Kasus: batas per jam tercapai walau per menit longgar; waktu tunggu mengikuti permintaan terlama di jendela jam.
test('check: batas per jam tercapai walau per menit longgar; retry mengikuti permintaan ke-5 terbaru', async () => {
  const db = new GuardDb({ application_logs: [...seedRequests(5, 3000)] })  // lima permintaan 3000 detik lalu
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => {  // ditolak
    assert.equal(e.code, 'rate_limited')  // rate_limited
    assert.equal(e.extra.retryAfterSec, 600) // 3600 - 3000
    return true
  })
})

// Kasus: permintaan pengguna lain, yang lama (di luar jendela), dan aksi lain tidak dihitung.
test('check: permintaan pengguna lain, lama (di luar jendela), atau aksi lain tidak dihitung', async () => {
  const db = new GuardDb({  // DB berisi catatan yang tidak relevan
    application_logs: [
      ...seedRequests(5, 5, 'u2'),  // pengguna lain
      ...seedRequests(5, 4000), // lebih dari satu jam
      ...Array.from({ length: 5 }, () => ({ user_id: 'u1', action: 'apply', status: 'success', created_at: ago(5) })),  // aksi lain (apply)
    ],
  })
  await guardFor(db).check('u1', '/cv')  // lolos
  assert.equal(aiRequests(db).length, 6)  // 5 sisa + 1 baru, hanya milik u1
})

// Kasus: tepat satu di bawah batas lolos, tepat di batas ditolak.
test('check: tepat satu di bawah batas lolos, di batas ditolak', async () => {
  const db = new GuardDb({ application_logs: seedRequests(2, 20) })  // dua permintaan sudah ada
  await guardFor(db).check('u1', '/cv') // permintaan ke-3 dari 3 per menit
  await assert.rejects(guardFor(db).check('u1', '/cv'), (e: any) => e.code === 'rate_limited') // ke-4
})

// Kasus: galat membaca batas laju atau mencatat permintaan -> 503 rate_limit_check_failed.
test('check: galat membaca batas laju atau mencatat permintaan -> 503 rate_limit_check_failed', async () => {
  const readFail = new GuardDb()  // DB gagal saat select
  readFail.failOn('application_logs', 'select')  // paksa select gagal
  await assert.rejects(guardFor(readFail).check('u1', '/cv'), (e: any) => e.statusCode === 503 && e.code === 'rate_limit_check_failed')  // ditolak 503

  const writeFail = new GuardDb()  // DB gagal saat insert
  writeFail.failOn('application_logs', 'insert')  // paksa insert gagal
  await assert.rejects(guardFor(writeFail).check('u1', '/cv'), (e: any) => e.statusCode === 503 && e.code === 'rate_limit_check_failed')  // ditolak 503
})

// Kasus: recordDraft mencatat action ai_draft; galat database tidak dilempar (pencatatan draf tidak boleh menggagalkan hasil).
test('recordDraft: mencatat action ai_draft; galat database tidak dilempar', async () => {
  const db = new GuardDb()
  await guardFor(db).recordDraft('u1', '/cover-letter')  // catat draf
  assert.equal(db.rows('application_logs').filter((r) => r.action === 'ai_draft' && r.user_id === 'u1').length, 1)  // satu baris ai_draft

  const broken = new GuardDb()
  broken.failOn('application_logs', 'insert')  // insert gagal
  await guardFor(broken).recordDraft('u1', '/cover-letter') // tidak melempar
})

// Kasus: aiLimitsFromEnv: bawaan 10 per menit dan 60 per jam; nilai nol, negatif, teks, atau desimal diabaikan.
test('aiLimitsFromEnv: bawaan 10/menit dan 60/jam; nilai tidak valid diabaikan', () => {
  assert.deepEqual(aiLimitsFromEnv({}), DEFAULT_AI_LIMITS)  // env kosong memakai bawaan
  assert.deepEqual(aiLimitsFromEnv({ AI_RATE_LIMIT_PER_MINUTE: '4', AI_RATE_LIMIT_PER_HOUR: '20' }), { perMinute: 4, perHour: 20 })  // nilai valid dipakai
  assert.deepEqual(aiLimitsFromEnv({ AI_RATE_LIMIT_PER_MINUTE: '0', AI_RATE_LIMIT_PER_HOUR: '-3' }), DEFAULT_AI_LIMITS)  // nol dan negatif diabaikan
  assert.deepEqual(aiLimitsFromEnv({ AI_RATE_LIMIT_PER_MINUTE: 'abc', AI_RATE_LIMIT_PER_HOUR: '1.5' }), DEFAULT_AI_LIMITS)  // teks dan desimal diabaikan
})

// ---- Rute /api/ai/*: penjaga berlaku sebelum pipeline --------------------------------------------------------------

let app: FastifyInstance  // app uji
let db: GuardDb  // DB tiruan
let pipelineCalls: string[]  // rekaman nama pipeline yang dipanggil
const original = {  // fungsi pipeline asli, disimpan agar bisa dipulihkan
  generateCoverLetter: aiPipelineService.generateCoverLetter,
  generateCV: aiPipelineService.generateCV,
  evaluateCV: aiPipelineService.evaluateCV,
  generateAnswer: aiPipelineService.generateAnswer,
  extractSkills: aiPipelineService.extractSkills,
  analyzeJobMatch: aiPipelineService.analyzeJobMatch,
  fillField: formAutofillService.fillField,
}

// Pembuat app uji: hook auth palsu (pengguna dari opsi, atau tanpa login bila null) dan rute AI asli dengan penjaga bawaan tes.
async function build(opts: { user?: string | null; limits?: AiLimits } = {}) {
  app = Fastify()  // app baru
  if (opts.user !== null) {  // pengguna login hanya bila opsi bukan null
    app.addHook('preHandler', async (req) => {  // hook auth palsu
      ;(req as any).user = { id: opts.user ?? 'u1' }
    })
  }
  await app.register(aiRoutes, { prefix: '/api/ai', guard: guardFor(db, opts.limits ?? LIMITS) })  // pasang rute AI asli dengan penjaga
}

// Sebelum tiap tes: DB baru dan semua pipeline diganti tiruan yang hanya mencatat nama yang dipanggil.
beforeEach(() => {
  db = new GuardDb()
  pipelineCalls = []
  const track = (name: string, value: any) => async () => {  // pembuat tiruan: catat nama lalu kembalikan nilai tetap
    pipelineCalls.push(name)
    return value
  }
  Object.assign(aiPipelineService, {  // timpa fungsi pipeline
    generateCoverLetter: track('cover-letter', { text: 'Surat', warnings: [], language: 'id', model: 'm' }),
    generateCV: track('cv', { text: 'CV', warnings: [], language: 'id', model: 'm' }),
    evaluateCV: track('cv/evaluate', { overallScore: 80 }),
    generateAnswer: track('answer', 'jawaban'),
    extractSkills: track('extract-skills', ['ts']),
    analyzeJobMatch: track('analyze-match', { matchScore: 70 }),
  })
  ;(formAutofillService as any).fillField = track('fill-form', { value: 'x' })  // timpa isian formulir
})
// Sesudah tiap tes: pulihkan fungsi asli dan tutup app.
afterEach(async () => {
  Object.assign(aiPipelineService, original)
  ;(formAutofillService as any).fillField = original.fillField
  await app?.close()
})

const post = (url: string, payload: any = {}) => app.inject({ method: 'POST', url, payload })  // pembantu POST ke rute
const ROUTES: Array<[string, any]> = [  // tujuh rute AI beserta badan permintaan sah
  ['/api/ai/cover-letter', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {} }],
  ['/api/ai/cv', { jobTitle: 'Dev', company: 'PT X', jobDescription: 'd', userProfile: {} }],
  ['/api/ai/cv/evaluate', { cvText: 'CV', jobTitle: 'Dev', company: 'PT X', jobDescription: 'd' }],
  ['/api/ai/answer', { question: 'q', questionType: 'text' }],
  ['/api/ai/extract-skills', { jobDescription: 'd' }],
  ['/api/ai/analyze-match', { jobDescription: 'd', userSkills: ['ts'] }],
  ['/api/ai/fill-form', { fields: [{ label: 'Nama' }], context: {} }],
]

// Kasus: kuota habis -> SEMUA rute di bawah /api/ai menjawab 429 quota_exhausted dan pipeline AI tidak dipanggil.
test('kuota habis: SEMUA rute /api/ai/* menjawab 429 quota_exhausted dan pipeline AI tidak dipanggil', async () => {
  db.quotaRow = { allowed: false, used: 10, limit_qty: 10, remaining: 0, period: 'monthly' }  // kuota habis
  await build()  // pasang rute
  for (const [url, payload] of ROUTES) {  // untuk setiap rute
    const res = await post(url, payload)  // panggil
    assert.equal(res.statusCode, 429, url)  // 429
    const body = res.json()  // badan JSON
    assert.equal(body.success, false, url)  // success false
    assert.equal(body.code, 'quota_exhausted', url)  // kode quota_exhausted
    assert.match(body.error, /Kuota draf AI bulan ini habis/, url)  // pesan Indonesia
    assert.deepEqual(body.quota, { quota: 10, used: 10, remaining: 0, allowed: false }, url)  // ringkasan kuota ikut
  }
  assert.deepEqual(pipelineCalls, [])  // pipeline tidak pernah dipanggil
})

// Kasus: kuota tersisa -> semua rute diteruskan ke pipeline dan permintaan dicatat.
test('kuota tersisa: semua rute diteruskan ke pipeline dan permintaan dicatat', async () => {
  await build({ limits: { perMinute: 100, perHour: 100 } })  // batas laju longgar
  for (const [url, payload] of ROUTES) {
    const res = await post(url, payload)
    assert.equal(res.statusCode, 200, url)  // 200 OK
  }
  assert.equal(pipelineCalls.length, ROUTES.length)  // semua pipeline terpanggil
  assert.equal(aiRequests(db).length, ROUTES.length)  // semua permintaan dicatat
})

// Kasus: batas laju: permintaan ke-4 dalam semenit = 429 rate_limited dengan header Retry-After; pipeline hanya dipanggil 3 kali.
test('batas laju: permintaan ke-4 dalam semenit = 429 rate_limited dengan header Retry-After; pipeline hanya dipanggil 3 kali', async () => {
  await build()
  for (let i = 0; i < 3; i++) assert.equal((await post('/api/ai/extract-skills', { jobDescription: 'd' })).statusCode, 200)  // tiga permintaan pertama lolos
  const res = await post('/api/ai/extract-skills', { jobDescription: 'd' })  // permintaan ke-4
  assert.equal(res.statusCode, 429)  // 429
  assert.equal(res.json().code, 'rate_limited')  // rate_limited
  assert.ok(res.json().retryAfterSec >= 1 && res.json().retryAfterSec <= 60)  // waktu tunggu antara 1 dan 60 detik
  assert.equal(res.headers['retry-after'], String(res.json().retryAfterSec))  // header Retry-After sama dengan badan
  assert.equal(pipelineCalls.length, 3)  // pipeline hanya 3 kali
})

// Kasus: batas laju per pengguna; pengguna lain tidak ikut terblokir.
test('batas laju per pengguna: pengguna lain tidak ikut terblokir', async () => {
  db = new GuardDb({ application_logs: seedRequests(3, 5, 'u1') })  // u1 sudah 3 permintaan
  await build({ user: 'u1' })  // app untuk u1
  assert.equal((await post('/api/ai/extract-skills', { jobDescription: 'd' })).statusCode, 429)  // u1 ditolak
  await app.close()  // tutup app
  await build({ user: 'u2' })  // app untuk u2
  assert.equal((await post('/api/ai/extract-skills', { jobDescription: 'd' })).statusCode, 200)  // u2 lolos
})

// Kasus: tanpa login -> 401, tanpa memanggil RPC kuota atau pipeline.
test('tanpa login: 401, tanpa memanggil RPC kuota atau pipeline', async () => {
  await build({ user: null })  // tanpa pengguna
  const res = await post('/api/ai/cover-letter', ROUTES[0][1])
  assert.equal(res.statusCode, 401)  // 401
  assert.deepEqual(db.rpcCalls, [])  // RPC kuota tidak dipanggil
  assert.deepEqual(pipelineCalls, [])  // pipeline tidak dipanggil
})

// Kasus: galat RPC kuota di rute -> 503 quota_check_failed dan pipeline tidak dipanggil.
test('galat RPC kuota: 503 quota_check_failed dan pipeline tidak dipanggil', async () => {
  db.rpcError = 'timeout'  // RPC galat
  await build()
  const res = await post('/api/ai/cv', ROUTES[1][1])
  assert.equal(res.statusCode, 503)  // 503
  assert.equal(res.json().code, 'quota_check_failed')  // kode quota_check_failed
  assert.deepEqual(pipelineCalls, [])  // pipeline tidak dipanggil
})

// Kasus: surat lamaran yang berhasil dicatat sebagai draf (ai_draft); yang gagal atau rute lain tidak memakai kuota.
test('surat lamaran yang berhasil dicatat sebagai draf (ai_draft); gagal atau rute lain tidak', async () => {
  await build({ limits: { perMinute: 100, perHour: 100 } })
  const drafts = () => db.rows('application_logs').filter((r) => r.action === 'ai_draft')  // pembantu: baris ai_draft

  assert.equal((await post('/api/ai/cv', ROUTES[1][1])).statusCode, 200)  // CV sukses
  assert.equal((await post('/api/ai/answer', ROUTES[3][1])).statusCode, 200)  // jawaban sukses
  assert.equal(drafts().length, 0)  // keduanya bukan draf surat: 0 draf

  ;(aiPipelineService as any).generateCoverLetter = async () => {  // pipeline surat gagal
    throw new Error('AI generation failed')
  }
  assert.equal((await post('/api/ai/cover-letter', ROUTES[0][1])).statusCode, 500)  // 500
  assert.equal(drafts().length, 0, 'gagal menghasilkan surat tidak memakai kuota')  // gagal tidak memakai kuota

  ;(aiPipelineService as any).generateCoverLetter = async () => ({ text: 'Surat', warnings: [], language: 'id', model: 'm' })  // pipeline surat berhasil
  assert.equal((await post('/api/ai/cover-letter', ROUTES[0][1])).statusCode, 200)  // 200
  assert.equal(drafts().length, 1)  // satu draf
  assert.equal(drafts()[0].user_id, 'u1')  // milik u1
})

// Kasus: migrasi kuota (dibaca sebagai teks SQL): kedua RPC menghitung baris yang ditulis backend dan memeriksa auth.uid().
test('migrasi kuota: kedua RPC menghitung baris yang ditulis backend (action dan status sama) dan memeriksa auth.uid()', () => {
  const sql = readFileSync(new URL('../../database/migrations/2026-11-18_ai_draft_quota_backend.sql', import.meta.url), 'utf8')  // baca file migrasi
  for (const fn of ['get_quota_status', 'consume_monthly_apply']) {  // dua fungsi SQL yang dicek
    const body = sql.slice(sql.indexOf(`function public.${fn}(`)).split('end $$;')[0]  // ambil badan fungsi
    // Selaras dengan remote (2026-11-19): hasil jsonb dan penghitung subscriptions, bukan returns table dan ai_applications.
    assert.ok(body.includes('returns jsonb'), `${fn}: tipe kembalian sama dengan remote (jsonb)`)  // tipe kembalian jsonb
    assert.ok(body.includes('monthly_quota') && body.includes('used_quota'), `${fn}: memakai penghitung subscriptions`)  // memakai penghitung subscriptions
    assert.ok(body.includes('from public.application_logs'), `${fn}: menghitung baris yang ditulis backend`)  // menghitung baris application_logs
    assert.ok(body.includes(`action = '${AI_DRAFT_ACTION}'`), `${fn}: action yang sama dengan recordDraft`)  // aksi sama dengan recordDraft
    assert.ok(body.includes(`status = 'success'`), `${fn}: status yang sama dengan recordDraft`)  // status sama dengan recordDraft
    assert.ok(body.includes('auth.uid() <> p_user_id'), `${fn}: hanya untuk diri sendiri`)  // hanya untuk diri sendiri
    assert.ok(body.includes(`'limit_qty'`), `${fn}: kunci limit_qty dibaca parseQuotaStatus`)  // kunci limit_qty dibaca parseQuotaStatus
    assert.ok(!body.includes('monthly_apply_used'), `${fn}: kolom itu tidak ada di remote`)  // kolom yang tidak ada di remote tidak dipakai
  }
  assert.ok(!/grant execute[^;]*authenticated/i.test(sql), 'EXECUTE tidak dibuka ke authenticated (sama dengan remote)')  // EXECUTE tidak dibuka ke authenticated
  for (const fn of ['get_quota_status', 'consume_monthly_apply']) {
    assert.ok(sql.includes(`grant execute on function public.${fn}(uuid)`), `${fn}: grant ke service_role`)  // grant ke service_role
  }
})
