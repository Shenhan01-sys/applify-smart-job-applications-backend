// Tes integrasi: endpoint POST /api/agent/security-code (api/routes: kode keamanan yang diketik pengguna saat agen menunggu kode dari email lowongan).
// Jenis: integrasi penuh; backend sungguhan jalan di port acak lewat tests/helpers/backendHarness.ts, database = Supabase tiruan strik (fakeSupabase.ts). Jalan: `npx tsx --test tests/integration/agent-code.test.ts`.
// Konsep: beforeEach = dijalankan sebelum tiap tes (padanan setUp() PHPUnit); after = sesudah semua tes (padanan tearDown/afterAll).
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after dari node:test
import assert from 'node:assert/strict'  // assert strict (===)

/**
 * Integrasi: POST /api/agent/security-code pada server sungguhan. Pengguna mengetik kode keamanan yang dikirim
 * situs lowongan lewat email; backend hanya menerimanya bila agen memang sedang menunggu, menyimpannya terenkripsi
 * (format yang dibaca worker), dan tidak pernah memantulkan kode itu.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, USER_B, uuid, future, past, decryptLikeWorker } = h  // ambil helper dari harness: api() (kirim request), fake (database tiruan), user A/B, uuid, waktu depan/lampau, dekripsi gaya worker

// Sebelum tiap tes: kosongkan data tiruan supaya tes tidak saling bergantung.
beforeEach(() => {
  fake.reset()  // hapus semua baris dan log request
})
// Setelah semua tes: matikan server tiruan lalu paksa proses selesai (server backend sungguhan tidak punya cara mati yang rapi).
after(async () => {
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // keluar proses dengan kode tes (di-unref agar tidak menahan)
})

const CODE = 'AB12CD34'  // kode keamanan contoh (8 karakter alfanumerik)

/** Pekerjaan apply yang sedang memproses dan baru saja mencatat awaiting_code. */
// waitingJob: menanam satu pekerjaan apply yang sedang diproses dan log "awaiting_code" bertenggat, yaitu keadaan agen sedang menunggu kode.
function waitingJob(over: { status?: string; logStatus?: string; until?: string | null; user?: { id: string } } = {}) {
  const user = over.user ?? USER_A  // pemilik default user A
  const queueJobId = uuid('c0de')  // id pekerjaan antrean
  fake.seed('automation_queue', { id: queueJobId, user_id: user.id, job_type: 'apply', status: over.status ?? 'processing', payload: {} })  // baris automation_queue: apply, status processing
  fake.seed('application_logs', {  // baris application_logs: status awaiting_code dengan batas waktu
    user_id: user.id,
    action: 'apply',
    status: over.logStatus ?? 'awaiting_code',
    details: { queue_job_id: queueJobId, ...(over.until === null ? {} : { awaiting_until: over.until ?? future(600_000) }) },
  })
  return queueJobId  // kembalikan id pekerjaan
}
const codes = () => fake.rows('agent_security_codes')  // codes(): baris agent_security_codes yang tersimpan

// Perilaku: tanpa token backend menjawab 401 dan tidak menyimpan apa pun.
// Dicegah: orang tanpa login menyuntikkan kode ke pekerjaan orang lain.
test('tanpa token: 401 dan tidak ada kode tersimpan', async () => {
  const id = waitingJob()  // tanam pekerjaan menunggu
  const res = await api('POST', '/api/agent/security-code', { user: null, body: { queue_job_id: id, code: CODE } })  // kirim tanpa user (user: null berarti tanpa header Authorization)
  assert.equal(res.status, 401)  // harapan: 401
  assert.equal(codes().length, 0)  // harapan: tidak ada kode tersimpan
})

// Perilaku: agen menunggu -> 202; kode disimpan terenkripsi (format yang dibaca worker), tidak pernah dipantulkan di jawaban, spasi dibuang.
// Dicegah: kode keamanan bocor di log, jawaban, atau database sebagai teks biasa.
test('agen menunggu: 202, kode tersimpan terenkripsi dan terbaca worker, jawaban tidak memuat kode', async () => {
  const id = waitingJob()
  const res = await api('POST', '/api/agent/security-code', { body: { queue_job_id: id, code: 'ab12 cd34' } })  // kirim kode dengan spasi 'ab12 cd34'
  assert.equal(res.status, 202, res.text)  // harapan: 202 (diterima)
  assert.deepEqual(res.body, { accepted: true })  // harapan: jawaban hanya {accepted:true}
  assert.ok(!res.text.includes('CD34') && !res.text.toLowerCase().includes('cd34'))  // harapan: jawaban tidak memuat kode dalam bentuk apa pun

  assert.equal(codes().length, 1)  // harapan: satu baris tersimpan
  const row = codes()[0]  // baris tersimpan
  assert.equal(row.queue_job_id, id)  // terkait pekerjaan yang benar
  assert.equal(row.user_id, USER_A.id)  // milik user A
  assert.equal(row.used_at, null)  // belum dipakai
  assert.ok(!JSON.stringify(row).toLowerCase().includes('ab12cd34'), 'kode tidak tersimpan sebagai teks biasa')  // harapan: kode tidak tersimpan sebagai teks biasa
  assert.equal(decryptLikeWorker(row.code_encrypted), 'ab12cd34', 'spasi dibuang, huruf besar-kecil dipertahankan, format dibaca worker')  // harapan: dekripsi seperti worker menghasilkan 'ab12cd34' (spasi dibuang, huruf dipertahankan)
  const ttl = new Date(row.expires_at).getTime() - Date.now()  // sisa masa berlaku
  assert.ok(ttl > 14 * 60_000 && ttl <= 15 * 60_000, `masa berlaku ${ttl} ms`)  // harapan: sekitar 15 menit
})

// Perilaku: bila agen tidak sedang menunggu (job selesai/pending, log lain, batas waktu lewat atau tanpa batas), jawaban 409 agent_not_waiting.
// Dicegah: kode dikirim ke pekerjaan yang sudah selesai sehingga tersimpan tanpa pernah dipakai.
test('agen tidak menunggu: 409 untuk job selesai, log bukan awaiting_code, batas waktu lewat atau tanpa batas waktu', async () => {
  for (const [name, over] of [  // lima keadaan "tidak menunggu"
    ['job completed', { status: 'completed' }],
    ['job pending', { status: 'pending' }],
    ['log bukan awaiting_code', { logStatus: 'ready' }],
    ['batas waktu lewat', { until: past() }],
    ['tanpa awaiting_until', { until: null }],
  ] as const) {
    const id = waitingJob(over as any)  // tanam pekerjaan sesuai keadaan
    const res = await api('POST', '/api/agent/security-code', { body: { queue_job_id: id, code: CODE } })  // kirim kode
    assert.equal(res.status, 409, name)  // harapan: 409
    assert.equal(res.body.error, 'agent_not_waiting', name)  // harapan: kode error agent_not_waiting
  }
  assert.equal(codes().length, 0)  // harapan: tidak ada kode tersimpan
})

// Perilaku: pekerjaan milik user lain atau tidak ada dijawab 404 (tidak membocorkan keberadaan).
test('pekerjaan milik pengguna lain atau tidak ada: 404', async () => {
  const mine = waitingJob()  // pekerjaan milik A
  assert.equal((await api('POST', '/api/agent/security-code', { user: USER_B, body: { queue_job_id: mine, code: CODE } })).status, 404)  // user B mencoba mengisi kode untuk pekerjaan A: 404
  assert.equal((await api('POST', '/api/agent/security-code', { body: { queue_job_id: uuid('dead'), code: CODE } })).status, 404)  // id pekerjaan yang tidak ada: 404
  assert.equal(codes().length, 0)  // harapan: tidak ada kode tersimpan
})

// Perilaku: masukan tidak sah ditolak 400: kode kosong, terlalu pendek, berisi simbol, terlalu panjang, bukan teks, dan id pekerjaan bukan UUID.
test('masukan tidak sah: 400 untuk kode kosong/terlalu pendek/berisi simbol dan id bukan uuid', async () => {
  const id = waitingJob()  // pekerjaan menunggu
  for (const code of ['', 'abc', 'AB!2CD34', 'x'.repeat(13), 12345678, null]) {  // daftar kode buruk
    const res = await api('POST', '/api/agent/security-code', { body: { queue_job_id: id, code } })  // kirim tiap kode buruk
    assert.equal(res.status, 400, `kode ${JSON.stringify(code)}`)  // harapan: 400
    assert.equal(res.body.error, 'invalid_code')  // harapan: kode error invalid_code
  }
  const badJob = await api('POST', '/api/agent/security-code', { body: { queue_job_id: 'bukan-uuid', code: CODE } })  // id pekerjaan bukan UUID
  assert.equal(badJob.status, 400)  // harapan: 400
  assert.equal(badJob.body.error, 'invalid_job')  // harapan: kode error invalid_job
  assert.equal(codes().length, 0)  // harapan: tidak ada yang tersimpan
})

// Perilaku: body bukan JSON atau terlalu besar memberi galat tetap (400/413) tanpa memantulkan isi body.
test('badan bukan JSON atau terlalu besar: galat tetap dan tidak memantulkan isi badan', async () => {
  const bad = await api('POST', '/api/agent/security-code', { rawBody: `{"code":"${CODE}", oops` })  // JSON rusak (rawBody dikirim apa adanya)
  assert.equal(bad.status, 400)  // harapan: 400
  assert.ok(!bad.text.includes(CODE), 'badan galat tidak memuat kode')  // harapan: jawaban tidak memuat kode

  const big = await api('POST', '/api/agent/security-code', { body: { queue_job_id: uuid('c0de'), code: CODE, pad: 'x'.repeat(5000) } })  // body 5000 karakter tambahan
  assert.equal(big.status, 413)  // harapan: 413 (terlalu besar)
  assert.ok(!big.text.includes(CODE))  // harapan: jawaban tidak memuat kode
})

// Perilaku: satu pekerjaan hanya boleh menerima tiga kode; yang keempat ditolak 429.
// Dicegah: brute force tebak kode atau spam ke tabel.
test('batas tiga kode per pekerjaan: keempat 429', async () => {
  const id = waitingJob()  // pekerjaan menunggu
  for (let i = 0; i < 3; i++) {  // tiga kiriman pertama
    const r = await api('POST', '/api/agent/security-code', { body: { queue_job_id: id, code: `CODE${i}XYZ` } })  // kirim kode ke-i
    assert.equal(r.status, 202, `kode ke-${i + 1}: ${r.text}`)  // harapan: 202
  }
  const over = await api('POST', '/api/agent/security-code', { body: { queue_job_id: id, code: 'CODE9XYZ' } })  // kiriman keempat
  assert.equal(over.status, 429)  // harapan: 429
  assert.equal(codes().length, 3)  // harapan: tetap tiga baris
})
