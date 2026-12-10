// Tes untuk services/security-code-guard.ts dan rute api/routes/agent-code.ts: pengguna mengirim kode keamanan (kode verifikasi dari portal) ke agen yang sedang menunggu.
// Jenis: unit murni (normalisasi, keputusan) + tes alur dengan FakeDb + tes HTTP lewat Fastify app.inject; tanpa jaringan. Jalankan: npx tsx --test tests/security-code.test.ts
// Konsep: kode disimpan terenkripsi dan sekali pakai (kedaluwarsa 15 menit, maksimal 3 per tugas), tidak pernah muncul di log atau balasan; galat database dibalas generik. Urutan penolakan tetap: 401, 400, 404, 409, 429, 503.
// Padanan Laravel: feature test endpoint dengan middleware auth, validator FormRequest, Crypt::encrypt, dan RateLimiter; assertStatus(202/400/404/409/429/500).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { decrypt } from '../services/token-crypto.ts'  // dekripsi token (untuk memastikan kode tersimpan terenkripsi)
// Hal yang diuji dari penjaga kode keamanan:
import {
  CODE_TTL_MS,  // masa berlaku kode (15 menit)
  MAX_CODES_PER_JOB,  // batas kode per tugas (3)
  decideAgentWaiting,  // keputusan: apakah agen sedang menunggu kode
  decideCodeQuota,  // keputusan: kuota kode per tugas
  isMissingTable,  // mengenali galat tabel tidak ada
  isUuid,  // cek format UUID
  normaliseCode,  // merapikan kode (buang spasi dan tanda hubung)
  submitSecurityCode,  // alur utama kirim kode
  validateSecurityCodeInput,  // validasi isi permintaan
  type WaitingFacts,  // tipe fakta tentang antrean dan log
} from '../services/security-code-guard.ts'
import { agentCodeRoutes } from '../api/routes/agent-code.ts'  // rute HTTP pengirim kode

/**
 * POST /api/agent/security-code: every rule is a pure function (tested without a database), the flow around
 * them runs against a fake database, and the HTTP layer is checked for what it writes to its log.
 * The key below is a dummy, only for this process. Nothing is sent and no network is used.
 */

const savedKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY  // simpan kunci enkripsi asli
const savedSessionKey = process.env.SESSION_ENCRYPTION_KEY  // simpan kunci sesi asli
before(() => {  // sebelum semua test: pasang kunci enkripsi uji
  process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'dummy-test-key-only-for-security-code-tests'  // kunci uji, bukan rahasia asli
})
after(() => {  // sesudah semua test: pulihkan env
  if (savedKey === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY  // pulihkan kunci enkripsi
  else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = savedKey  // atau hapus bila dulu tidak ada
  if (savedSessionKey === undefined) delete process.env.SESSION_ENCRYPTION_KEY  // pulihkan kunci sesi
  else process.env.SESSION_ENCRYPTION_KEY = savedSessionKey  // atau hapus bila dulu tidak ada
})

const NOW = new Date('2026-11-23T10:00:00.000Z')  // waktu tetap uji
const LATER = '2026-11-23T10:08:00.000Z'  // batas tunggu agen: 8 menit lagi
const EARLIER = '2026-11-23T09:59:00.000Z'  // batas tunggu yang sudah lewat
const JOB = '11111111-1111-4111-8111-111111111111'  // id tugas antrean uji
const OTHER_JOB = '22222222-2222-4222-8222-222222222222'  // id tugas lain
const CODE = 'Zx81QQ73pK'  // kode uji

// ---------------------------------------------------------------- pure: input

// Perilaku: normaliseCode memangkas spasi dan tanda hubung, mempertahankan huruf besar-kecil.
test('normaliseCode: trim, spaces and dashes removed, case kept', () => {
  assert.equal(normaliseCode('  ab12 cd34  '), 'ab12cd34')  // spasi dibuang
  assert.equal(normaliseCode('AB12-CD34'), 'AB12CD34')  // tanda hubung dibuang
  assert.equal(normaliseCode('Ab 1-2 c'), 'Ab12c')  // campuran
  assert.equal(normaliseCode('1234'), '1234')  // empat digit sah
  assert.equal(normaliseCode('123456789012'), '123456789012')  // dua belas karakter sah
})

// Perilaku: panjang salah, karakter lain, atau bukan string menghasilkan null.
test('normaliseCode: wrong length, other characters or non-strings give null', () => {
  for (const bad of ['', '   ', '123', '1234567890123', 'ab_12', 'ab.12', 'ab!cd', 'ábcd12', '12​34', '1234\n5678x9012']) {  // panjang atau karakter tidak sah
    assert.equal(normaliseCode(bad), null, JSON.stringify(bad))  // null
  }
  for (const bad of [undefined, null, 123456, {}, [], true]) assert.equal(normaliseCode(bad as any), null)  // bukan string
})

// Perilaku: isUuid menerima UUID dan menolak sisanya.
test('isUuid accepts a UUID and rejects the rest', () => {
  assert.equal(isUuid(JOB), true)  // UUID sah
  assert.equal(isUuid(JOB.toUpperCase()), true)  // huruf besar sah
  for (const bad of ['', 'abc', JOB + 'x', JOB.slice(1), 123, null, undefined, {}]) assert.equal(isUuid(bad as any), false)  // bentuk salah
})

// Perilaku: isi permintaan yang baik mengembalikan kode ternormalisasi.
test('validateSecurityCodeInput: good body returns the normalised code', () => {
  assert.deepEqual(validateSecurityCodeInput({ queue_job_id: JOB, code: ' ab12-cd34 ' }), {  // kode dengan spasi dan tanda hubung
    ok: true,  // ok
    queueJobId: JOB,  // id tugas
    code: 'ab12cd34',  // kode rapi
  })
})

// Perilaku: kode salah atau hilang menghasilkan 400 invalid_code.
test('validateSecurityCodeInput: bad or missing code is invalid_code', () => {
  for (const body of [undefined, null, 'text', 42, [], {}, { queue_job_id: JOB }, { queue_job_id: JOB, code: 123456 }, { queue_job_id: JOB, code: '12' }, { queue_job_id: JOB, code: 'a b' }]) {  // berbagai isi tak sah
    assert.deepEqual(validateSecurityCodeInput(body), { ok: false, status: 400, error: 'invalid_code' }, JSON.stringify(body))  // jawaban tetap
  }
})

// Perilaku: id tugas salah menghasilkan 400 invalid_job; kode divalidasi lebih dulu.
test('validateSecurityCodeInput: bad queue_job_id is invalid_job, and the code is checked first', () => {
  for (const id of [undefined, '', 'not-a-uuid', 42, null]) {  // id tak sah
    assert.deepEqual(validateSecurityCodeInput({ queue_job_id: id, code: CODE }), { ok: false, status: 400, error: 'invalid_job' })  // jawaban invalid_job
  }
  assert.deepEqual(validateSecurityCodeInput({ queue_job_id: 'x', code: '1' }), { ok: false, status: 400, error: 'invalid_code' })  // kode tak sah dan id tak sah: yang dilaporkan invalid_code
})

// ---------------------------------------------------------------- pure: waiting and quota

// Pembantu: fakta antrean dan log default untuk keputusan agen menunggu.
const waiting = (over: Partial<WaitingFacts> = {}): WaitingFacts => ({
  queueJob: { status: 'processing' },  // tugas sedang diproses
  latestLog: { status: 'awaiting_code', details: { awaiting_until: LATER } },  // log terbaru: menunggu kode dengan tenggat
  now: NOW,  // waktu sekarang
  ...over,  // timpa bawaan
})

// Perilaku: tugas processing dengan log awaiting_code yang masih hidup dinyatakan ok.
test('decideAgentWaiting: processing job with a live awaiting_code log is ok', () => {
  assert.deepEqual(decideAgentWaiting(waiting()), { ok: true })  // hasil ok
})

// Perilaku: tanpa baris antrean hasilnya 404.
test('decideAgentWaiting: no queue row is 404', () => {
  assert.deepEqual(decideAgentWaiting(waiting({ queueJob: null })), { ok: false, status: 404, error: 'job_not_found' })  // queueJob null: 404
})

// Perilaku: tugas yang bukan processing dijawab 409 agent_not_waiting.
test('decideAgentWaiting: job not processing is 409 agent_not_waiting', () => {
  for (const status of ['pending', 'completed', 'failed', 'cancelled', null, undefined]) {  // status lain
    assert.deepEqual(  // tiap status
      decideAgentWaiting(waiting({ queueJob: { status } })),
      { ok: false, status: 409, error: 'agent_not_waiting' },  // 409 agent_not_waiting
      String(status)
    )
  }
})

// Perilaku: tanpa log, atau log terbaru bukan awaiting_code, dijawab 409.
test('decideAgentWaiting: no log, or newest log not awaiting_code, is 409', () => {
  const notWaiting = { ok: false, status: 409, error: 'agent_not_waiting' }  // jawaban tetap
  assert.deepEqual(decideAgentWaiting(waiting({ latestLog: null })), notWaiting)  // tanpa log
  for (const status of ['success', 'failed', 'processing', 'submit_unverified', null, undefined]) {  // status lain
    assert.deepEqual(decideAgentWaiting(waiting({ latestLog: { status, details: { awaiting_until: LATER } } })), notWaiting, String(status))  // 409
  }
})

// Perilaku: tenggat lewat, sama dengan sekarang, hilang, atau tidak terbaca dijawab 409.
test('decideAgentWaiting: awaiting_until past, equal to now, missing or unparsable is 409', () => {
  const notWaiting = { ok: false, status: 409, error: 'agent_not_waiting' }  // jawaban tetap
  for (const awaiting_until of [EARLIER, NOW.toISOString(), undefined, null, '', 'tomorrow-ish', {}, []]) {  // tenggat tidak berlaku
    assert.deepEqual(
      decideAgentWaiting(waiting({ latestLog: { status: 'awaiting_code', details: { awaiting_until } } })),  // tiap kasus
      notWaiting,  // 409
      JSON.stringify(awaiting_until)
    )
  }
  assert.deepEqual(decideAgentWaiting(waiting({ latestLog: { status: 'awaiting_code', details: null } })), notWaiting)  // tenggat teks rusak
  assert.deepEqual(decideAgentWaiting(waiting({ latestLog: { status: 'awaiting_code' } })), notWaiting)  // tenggat bukan teks
})

// Perilaku: kuota: di bawah batas ok, mencapai atau melebihi batas 429 too_many_codes.
test('decideCodeQuota: below the cap ok, at or above is 429 too_many_codes', () => {
  assert.equal(MAX_CODES_PER_JOB, 3)  // batas 3
  for (const n of [0, 1, 2]) assert.deepEqual(decideCodeQuota(n), { ok: true })  // 0, 1, 2 ok
  for (const n of [3, 4, 50]) assert.deepEqual(decideCodeQuota(n), { ok: false, status: 429, error: 'too_many_codes' })  // 3 ke atas ditolak
})

// Perilaku: isMissingTable hanya mengenali 42P01 dan PGRST205.
test('isMissingTable: 42P01 and PGRST205 only', () => {
  assert.equal(isMissingTable({ code: '42P01' }), true)  // kode Postgres tabel tidak ada
  assert.equal(isMissingTable({ code: 'PGRST205' }), true)  // kode PostgREST tabel tidak ada
  for (const e of [{ code: '23503' }, { code: 'PGRST116' }, {}, null, undefined]) assert.equal(isMissingTable(e as any), false)  // kode lain bukan tabel hilang
})

// ---------------------------------------------------------------- flow with a fake database

// Pembantu: database palsu dengan satu tugas apply processing dan log awaiting_code yang masih hidup.
function makeDb(seed: Record<string, any[]> = {}): FakeDb {
  return new FakeDb({
    automation_queue: [{ id: JOB, user_id: 'u1', job_type: 'apply', status: 'processing' }],  // tugas antrean milik u1
    application_logs: [  // log menunggu kode
      {
        user_id: 'u1',
        action: 'apply',
        status: 'awaiting_code',
        details: { queue_job_id: JOB, awaiting_until: LATER },  // tenggat 8 menit lagi
        created_at: '2026-11-23T09:58:00.000Z',  // log dibuat 2 menit lalu
      },
    ],
    agent_security_codes: [],  // belum ada kode tersimpan
    ...seed,  // timpa dengan seed
  })
}

// Pembantu: kirim kode ke alur dengan waktu tetap.
const send = (db: FakeDb, body: unknown = { queue_job_id: JOB, code: CODE }, userId: string | null = 'u1') =>
  submitSecurityCode(db, userId, body, NOW)

// Pembantu: pastikan tidak ada penulisan ke database.
const noWrites = (db: FakeDb) => assert.equal(db.writes.length, 0, 'nothing may be written')

// Perilaku: berhasil 202, menyimpan satu baris terenkripsi yang bila didekripsi menjadi kode ternormalisasi.
test('flow: 202, stores one encrypted row that decrypts to the normalised code', async () => {
  const db = makeDb()  // database dengan keadaan siap
  const res = await send(db, { queue_job_id: JOB, code: ' zx81-QQ73 pK ' })  // kode berspasi dan bertanda hubung
  assert.deepEqual(res, { status: 202, body: { accepted: true } })  // 202 accepted

  const rows = db.rows('agent_security_codes')  // baris kode tersimpan
  assert.equal(rows.length, 1)  // satu baris
  assert.equal(rows[0].user_id, 'u1')  // milik u1
  assert.equal(rows[0].queue_job_id, JOB)  // untuk tugas yang benar
  assert.equal(decrypt(rows[0].code_encrypted), 'zx81QQ73pK')  // didekripsi jadi kode rapi
  assert.equal(rows[0].expires_at, new Date(NOW.getTime() + CODE_TTL_MS).toISOString())  // kedaluwarsa 15 menit dari sekarang
  assert.equal(rows[0].used_at, undefined)  // belum terpakai
  assert.equal(CODE_TTL_MS, 15 * 60 * 1000)  // masa berlaku 15 menit
})

// Perilaku: kode asli tidak muncul di baris, penulisan, atau balasan; enkripsi berbeda tiap kali.
test('flow: the plain code appears in no inserted row, no write and no reply', async () => {
  const db = makeDb()  // database
  const res = await send(db)  // kirim kode
  const everything = JSON.stringify([db.writes, db.rows('agent_security_codes'), res])  // gabungan penulisan, baris, dan balasan
  assert.equal(everything.includes(CODE), false)  // kode asli tidak ada
  assert.equal(everything.includes('Zx81QQ73'), false)  // potongan kode tidak ada
  // Two encryptions of the same code differ (random iv), so an equal ciphertext cannot be used as a guess oracle.
  const db2 = makeDb()
  await send(db2)  // kirim lagi di database lain
  assert.notEqual(db.rows('agent_security_codes')[0].code_encrypted, db2.rows('agent_security_codes')[0].code_encrypted)  // teks terenkripsi berbeda (IV acak)
})

// Perilaku: 401 tanpa pengguna, sebelum pemeriksaan lain.
test('flow: 401 without a user, before any other check', async () => {
  const db = makeDb()  // database
  for (const userId of [null, undefined, '']) {  // pengguna kosong
    const res = await submitSecurityCode(db, userId as any, { queue_job_id: 'bad', code: '1' }, NOW)  // kirim dengan id tugas rusak
    assert.deepEqual(res, { status: 401, body: { error: 'Unauthorized' } })  // tetap 401
  }
  noWrites(db)  // tidak ada penulisan
})

// Perilaku: 400 invalid_code dan invalid_job, tidak ada yang ditulis.
test('flow: 400 invalid_code and invalid_job, nothing written', async () => {
  const db = makeDb()  // database
  assert.deepEqual(await send(db, { queue_job_id: JOB, code: 'no' }), { status: 400, body: { error: 'invalid_code' } })  // kode terlalu pendek
  assert.deepEqual(await send(db, { queue_job_id: JOB }), { status: 400, body: { error: 'invalid_code' } })  // kode hilang
  assert.deepEqual(await send(db, { queue_job_id: 'abc', code: CODE }), { status: 400, body: { error: 'invalid_job' } })  // id tugas salah
  assert.deepEqual(await send(db, null), { status: 400, body: { error: 'invalid_code' } })  // isi bukan objek
  noWrites(db)  // tidak ada penulisan
})

// Perilaku: 404 untuk tugas tak dikenal, tugas pengguna lain, atau tugas yang bukan apply.
test('flow: 404 for an unknown job, a job of another user or a job that is not an apply job', async () => {
  const db = makeDb({  // database dengan dua tugas bermasalah
    automation_queue: [
      { id: JOB, user_id: 'u2', job_type: 'apply', status: 'processing' },  // milik u2
      { id: OTHER_JOB, user_id: 'u1', job_type: 'email_apply', status: 'processing' },  // jenis email_apply
    ],
  })
  for (const id of [JOB, OTHER_JOB, '33333333-3333-4333-8333-333333333333']) {  // tiga id
    assert.deepEqual(await send(db, { queue_job_id: id, code: CODE }), { status: 404, body: { error: 'job_not_found' } }, id)  // 404
  }
  noWrites(db)  // tidak ada penulisan
})

// Perilaku: 409 bila tugas bukan processing.
test('flow: 409 when the queue job is not processing', async () => {
  for (const status of ['pending', 'completed', 'failed']) {  // status yang ditolak
    const db = makeDb({ automation_queue: [{ id: JOB, user_id: 'u1', job_type: 'apply', status }] })  // database
    assert.deepEqual(await send(db), { status: 409, body: { error: 'agent_not_waiting' } }, status)  // 409 agent_not_waiting
    noWrites(db)  // tidak ada penulisan
  }
})

// Perilaku: 409 tanpa log, tenggat lewat, log terbaru bukan menunggu, atau log milik pengguna atau tugas lain.
test('flow: 409 without any log, with a past deadline, or when the newest log is not awaiting_code', async () => {
  const log = (status: string, created_at: string, until = LATER, queue_job_id = JOB, user_id = 'u1') => ({  // pembantu: buat baris log
    user_id,
    action: 'apply',
    status,
    details: { queue_job_id, awaiting_until: until },
    created_at,
  })
  const cases: Record<string, any[]> = {  // lima kondisi log
    'no log': [],  // tanpa log
    'deadline passed': [log('awaiting_code', '2026-11-23T09:50:00.000Z', EARLIER)],  // tenggat lewat
    'newer success log': [log('awaiting_code', '2026-11-23T09:50:00.000Z'), log('success', '2026-11-23T09:59:00.000Z')],  // ada log sukses yang lebih baru
    'only other user log': [log('awaiting_code', '2026-11-23T09:50:00.000Z', LATER, JOB, 'u2')],  // log hanya milik pengguna lain
    'only other job log': [log('awaiting_code', '2026-11-23T09:50:00.000Z', LATER, OTHER_JOB)],  // log hanya milik tugas lain
  }
  for (const [name, application_logs] of Object.entries(cases)) {  // tiap kondisi
    const db = makeDb({ application_logs })  // database
    assert.deepEqual(await send(db), { status: 409, body: { error: 'agent_not_waiting' } }, name)  // 409
    noWrites(db)  // tidak ada penulisan
  }
})

// Perilaku: hanya log terbaru yang dihitung; log lama yang bukan menunggu tidak menghalangi.
test('flow: only the newest log counts, so an older non-waiting log does not block', async () => {
  const db = makeDb({  // database
    application_logs: [  // log lama
      { user_id: 'u1', action: 'apply', status: 'failed', details: { queue_job_id: JOB }, created_at: '2026-11-23T09:40:00.000Z' },  // log gagal lebih lama
      { user_id: 'u1', action: 'apply', status: 'awaiting_code', details: { queue_job_id: JOB, awaiting_until: LATER }, created_at: '2026-11-23T09:58:00.000Z' },  // log awaiting_code lebih baru
    ],
  })
  assert.equal((await send(db)).status, 202)  // 202
})

// Perilaku: 429 mulai dari kode ketiga, apa pun keadaan kode lama (terpakai atau kedaluwarsa tetap dihitung).
test('flow: 429 from the third stored code on, whatever the state of the earlier ones', async () => {
  const stored = (extra: Record<string, any> = {}) => ({ user_id: 'u1', queue_job_id: JOB, code_encrypted: 'x', ...extra })  // pembantu: baris kode tersimpan
  const two = makeDb({ agent_security_codes: [stored(), stored({ used_at: EARLIER })] })  // dua kode lama dengan keadaan berbeda
  assert.equal((await send(two)).status, 202)  // kode ketiga diterima
  assert.equal(two.rows('agent_security_codes').length, 3)  // kini tiga baris
  assert.deepEqual(await send(two), { status: 429, body: { error: 'too_many_codes' } })  // kode keempat ditolak 429
  assert.equal(two.rows('agent_security_codes').length, 3)  // tidak bertambah

  const expired = makeDb({  // kode kedaluwarsa dan terpakai
    agent_security_codes: [stored({ used_at: EARLIER }), stored({ expires_at: EARLIER }), stored({ used_at: EARLIER })],
  })
  assert.deepEqual(await send(expired), { status: 429, body: { error: 'too_many_codes' } })  // ditolak 429
  noWrites(expired)  // tidak ada penulisan
})

// Perilaku: kode milik tugas lain tidak dihitung ke batas.
test('flow: codes of another queue job do not count toward the cap', async () => {
  const other = { user_id: 'u1', queue_job_id: OTHER_JOB, code_encrypted: 'x' }  // kode tugas lain
  const db = makeDb({ agent_security_codes: [other, other, other, other] })  // empat kode tugas lain
  assert.equal((await send(db)).status, 202)  // 202
})

// Perilaku: kegagalan pertama menang menurut urutan yang terdokumentasi.
test('flow: first failure wins in the documented order', async () => {
  const full = Array.from({ length: 3 }, () => ({ user_id: 'u1', queue_job_id: JOB, code_encrypted: 'x' }))  // tiga kode tersimpan
  // 404 beats 409 and 429
  let db = makeDb({ automation_queue: [], agent_security_codes: full })
  assert.equal((await send(db)).status, 404)  // tugas hilang: 404 lebih dulu dari 429
  // 409 beats 429
  db = makeDb({ automation_queue: [{ id: JOB, user_id: 'u1', job_type: 'apply', status: 'pending' }], agent_security_codes: full })
  assert.equal((await send(db)).status, 409)  // tugas tidak diproses: 409
  // 400 beats 404
  db = makeDb({ automation_queue: [] })
  assert.equal((await send(db, { queue_job_id: JOB, code: '1' })).status, 400)  // kode salah: 400 paling awal
})

// Perilaku: 503 feature_unavailable bila tabel hilang (saat hitung atau sisip, dua kode galat).
test('flow: 503 feature_unavailable when the table is missing (count or insert, 42P01 or PGRST205)', async () => {
  for (const [op, code] of [['select', '42P01'], ['select', 'PGRST205'], ['insert', '42P01'], ['insert', 'PGRST205']] as const) {  // empat kombinasi operasi dan kode
    const db = makeDb()  // database
    db.failOn('agent_security_codes', op, `relation "agent_security_codes" does not exist ${CODE}`, code)  // paksa gagal
    const res = await send(db)  // kirim
    assert.deepEqual({ status: res.status, body: res.body }, { status: 503, body: { error: 'feature_unavailable' } }, `${op} ${code}`)  // 503 feature_unavailable
    assert.equal(JSON.stringify(res).includes(CODE), false)  // kode tidak bocor
  }
})

// Perilaku: tabel hilang tidak menyembunyikan 404 atau 409 (hitungan berjalan terakhir).
test('flow: a missing table does not hide a 404 or 409 (the count runs last)', async () => {
  const db = makeDb({ automation_queue: [] })  // tanpa tugas antrean
  db.failOn('agent_security_codes', 'select', 'missing', '42P01')  // hitung gagal tabel hilang
  assert.equal((await send(db)).status, 404)  // tetap 404
})

// Perilaku: 500 dengan isi generik saat database gagal, dan tidak ada rahasia di balasan.
test('flow: 500 with a generic body when the database fails, and no secret reaches body or log note', async () => {
  const cases: Array<[string, 'select' | 'insert']> = [  // empat operasi yang digagalkan
    ['automation_queue', 'select'],
    ['application_logs', 'select'],
    ['agent_security_codes', 'select'],
    ['agent_security_codes', 'insert'],
  ]
  for (const [table, op] of cases) {  // tiap kasus
    const db = makeDb()  // database
    db.failOn(table, op, `Failing row contains (${CODE}, secret-ciphertext)`, '23503')  // galat berisi kode dan ciphertext
    const res = await send(db)  // kirim
    assert.equal(res.status, 500, `${table}.${op}`)  // 500
    assert.deepEqual(res.body, { error: 'internal_error' })  // isi generik
    const seen = JSON.stringify(res)  // gabungan balasan
    assert.equal(seen.includes(CODE), false)  // kode tidak bocor
    assert.equal(seen.includes('secret-ciphertext'), false)  // ciphertext tidak bocor
    assert.match(res.logNote ?? '', /db code 23503/)  // catatan log internal berisi kode galat database
    assert.equal(db.rows('agent_security_codes').length, 0)  // tidak ada baris tersimpan
  }
})

// Perilaku: 500 bila enkripsi tidak mungkin (tanpa kunci); pesan galat tidak diteruskan.
test('flow: 500 when encryption is not possible (no key), message not forwarded', async () => {
  const keep = process.env.OAUTH_TOKEN_ENCRYPTION_KEY  // simpan kunci
  const keepSession = process.env.SESSION_ENCRYPTION_KEY  // simpan kunci sesi
  delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY  // hapus kunci enkripsi
  delete process.env.SESSION_ENCRYPTION_KEY  // hapus kunci sesi
  try {  // try/finally pulihkan env
    const db = makeDb()  // database
    const res = await send(db)  // kirim
    assert.equal(res.status, 500)  // 500
    assert.deepEqual(res.body, { error: 'internal_error' })  // isi generik
    assert.match(res.logNote ?? '', /encrypt failed/)  // catatan log internal menyebut enkripsi gagal
    assert.equal(db.rows('agent_security_codes').length, 0)  // tidak ada baris
  } finally {
    process.env.OAUTH_TOKEN_ENCRYPTION_KEY = keep  // pulihkan kunci
    if (keepSession !== undefined) process.env.SESSION_ENCRYPTION_KEY = keepSession  // pulihkan kunci sesi
  }
})

// ---------------------------------------------------------------- HTTP layer and logging

// The HTTP layer reads the real clock, so its waiting log has a deadline far in the future.
const httpDb = (seed: Record<string, any[]> = {}) =>
  makeDb({  // pembantu: database siap untuk tes HTTP
    application_logs: [  // log menunggu kode
      { user_id: 'u1', action: 'apply', status: 'awaiting_code', details: { queue_job_id: JOB, awaiting_until: '2999-01-01T00:00:00.000Z' }, created_at: '2026-11-23T09:58:00.000Z' },  // log awaiting_code milik u1
    ],
    ...seed,  // timpa dengan seed
  })

// Pembantu: bangun aplikasi Fastify dengan log yang ditangkap dan rute pengirim kode.
async function buildApp(db: FakeDb, user: { id: string } | null = { id: 'u1' }) {
  const lines: string[] = []  // penampung baris log
  const app = Fastify({ logger: { level: 'trace', stream: { write: (s: string) => void lines.push(s) } } })  // logger tingkat trace yang menulis ke penampung
  // Same position as the real auth middleware: a preHandler hook of the parent scope.
  app.addHook('preHandler', async (req) => {
    if (user) (req as any).user = user  // pasang pengguna bila ada
  })
  await app.register(agentCodeRoutes, { prefix: '/api/agent', db })  // daftarkan rute pengirim kode
  return { app, logs: () => lines.join('') }  // kembalikan aplikasi dan pembaca log
}

// Pembantu: kirim POST ke rute kode keamanan.
const post = (app: Awaited<ReturnType<typeof buildApp>>['app'], payload: string | object, headers: Record<string, string> = {}) =>
  app.inject({  // tanpa port
    method: 'POST',
    url: '/api/agent/security-code',  // alamat rute
    payload: payload as any,  // isi permintaan
    headers: typeof payload === 'string' ? { 'content-type': 'application/json', ...headers } : headers,  // teks mentah diberi header JSON
  })

// Perilaku: 202 { accepted: true }, baris tersimpan, dan tidak ada apa pun tentang kode di log.
test('http: 202 { accepted: true }, row stored, and nothing about the code in the log', async () => {
  const db = httpDb()  // database
  const { app, logs } = await buildApp(db)  // aplikasi
  const res = await post(app, { queue_job_id: JOB, code: CODE })  // kirim kode
  assert.equal(res.statusCode, 202)  // 202
  assert.deepEqual(res.json(), { accepted: true })  // balasan accepted
  assert.equal(decrypt(db.rows('agent_security_codes')[0].code_encrypted), CODE)  // kode terenkripsi di database
  const text = logs()  // teks log
  assert.ok(text.length > 0, 'the logger was active')  // logger memang aktif
  assert.equal(text.includes(CODE), false)  // kode tidak ada di log
  assert.equal(text.includes(db.rows('agent_security_codes')[0].code_encrypted), false)  // ciphertext tidak ada di log
  await app.close()  // tutup aplikasi
})

// Perilaku: 401 tanpa pengguna.
test('http: 401 without a user', async () => {
  const db = httpDb()  // database
  const { app } = await buildApp(db, null)  // aplikasi tanpa pengguna
  const res = await post(app, { queue_job_id: JOB, code: CODE })  // kirim
  assert.equal(res.statusCode, 401)  // 401
  assert.deepEqual(res.json(), { error: 'Unauthorized' })  // isi Unauthorized
  noWrites(db)  // tidak ada penulisan
  await app.close()  // tutup aplikasi
})

// Perilaku: status alur diteruskan lewat HTTP (400, 404, 409, 429).
test('http: status codes of the flow come through (400, 404, 409, 429)', async () => {
  const stored = { user_id: 'u1', queue_job_id: JOB, code_encrypted: 'x' }  // kode tersimpan
  const cases: Array<[Record<string, any[]>, object, number, string]> = [  // tabel kasus [seed, isi, status, galat]
    [{}, { queue_job_id: JOB, code: 'x' }, 400, 'invalid_code'],  // kode terlalu pendek
    [{}, { queue_job_id: 'x', code: CODE }, 400, 'invalid_job'],  // id tugas salah
    [{ automation_queue: [] }, { queue_job_id: JOB, code: CODE }, 404, 'job_not_found'],  // tugas hilang
    [{ application_logs: [] }, { queue_job_id: JOB, code: CODE }, 409, 'agent_not_waiting'],  // tanpa log
    [{ agent_security_codes: [stored, stored, stored] }, { queue_job_id: JOB, code: CODE }, 429, 'too_many_codes'],  // sudah tiga kode
  ]
  for (const [seed, body, status, error] of cases) {  // tiap kasus
    const { app } = await buildApp(httpDb(seed))  // aplikasi
    const res = await post(app, body)  // kirim
    assert.equal(res.statusCode, status, error)  // status sesuai
    assert.deepEqual(res.json(), { error })  // isi galat sesuai
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: isi bukan JSON valid dibalas 400 tetap dan log tidak memuat kode.
test('http: a body that is not valid JSON gets a fixed 400 and the log does not quote the code', async () => {
  const db = httpDb()  // database
  const { app, logs } = await buildApp(db)  // aplikasi
  const res = await post(app, `{"queue_job_id":"${JOB}","code":"${CODE}"`)  // JSON terpotong
  assert.equal(res.statusCode, 400)  // 400
  assert.deepEqual(res.json(), { error: 'invalid_request' })  // isi invalid_request
  assert.equal(res.body.includes(CODE), false)  // balasan tanpa kode
  assert.equal(logs().includes(CODE), false)  // log tanpa kode
  assert.ok(logs().includes('security-code request rejected'))  // log mencatat penolakan
  noWrites(db)  // tidak ada penulisan
  await app.close()  // tutup aplikasi
})

// Perilaku: isi terlalu besar ditolak 413 tanpa menggemakan isinya.
test('http: an oversized body is refused (413 handled as 4xx) without echoing it', async () => {
  const db = httpDb()  // database
  const { app, logs } = await buildApp(db)  // aplikasi
  const res = await post(app, { queue_job_id: JOB, code: CODE, padding: 'x'.repeat(5000) })  // isi dengan padding besar
  assert.equal(res.statusCode, 413)  // 413
  assert.deepEqual(res.json(), { error: 'invalid_request' })  // isi invalid_request
  assert.equal(logs().includes(CODE), false)  // log tanpa kode
  noWrites(db)  // tidak ada penulisan
  await app.close()  // tutup aplikasi
})

// Perilaku: sisip gagal dibalas 500 { error: internal_error } dan log memuat kode galat database tanpa kode rahasia.
test('http: a failing insert is 500 { error: internal_error } and the log holds no code and no ciphertext', async () => {
  const db = httpDb()  // database
  db.failOn('agent_security_codes', 'insert', `Failing row contains (${CODE})`, '23503')  // paksa sisip gagal
  const { app, logs } = await buildApp(db)  // aplikasi
  const res = await post(app, { queue_job_id: JOB, code: CODE })  // kirim
  assert.equal(res.statusCode, 500)  // 500
  assert.deepEqual(res.json(), { error: 'internal_error' })  // isi generik
  assert.equal(logs().includes(CODE), false)  // log tanpa kode
  assert.ok(logs().includes('db code 23503'))  // log memuat kode galat database
  await app.close()  // tutup aplikasi
})

// Perilaku: tabel hilang dibalas 503 feature_unavailable.
test('http: missing table is 503 feature_unavailable', async () => {
  const db = httpDb()  // database
  db.failOn('agent_security_codes', 'select', 'does not exist', 'PGRST205')  // paksa tabel hilang
  const { app } = await buildApp(db)  // aplikasi
  const res = await post(app, { queue_job_id: JOB, code: CODE })  // kirim
  assert.equal(res.statusCode, 503)  // 503
  assert.deepEqual(res.json(), { error: 'feature_unavailable' })  // isi feature_unavailable
  await app.close()  // tutup aplikasi
})
