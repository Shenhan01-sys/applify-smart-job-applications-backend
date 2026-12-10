// Tes unit untuk services/numes-keys.ts: kolam beberapa kunci API Numes (penyedia model AI) dengan rotasi round-robin, pendinginan kunci dan model, serta anggaran waktu.
// Jenis: unit murni dengan jam palsu (fakeClock) dan panggilan palsu (harness); tanpa jaringan dan tanpa kunci asli (nilai kunci uji hanya penanda). Jalankan: npx tsx --test tests/numes-keys.test.ts
// Konsep: 401/402/403/429 berarti masalah pada KUNCI, jadi coba kunci lain dan dinginkan kunci itu; 5xx, batas waktu, dan galat jaringan berarti masalah pada MODEL atau server, jadi berhenti dan lepas model itu tanpa menghabiskan semua kunci.
// Padanan Laravel: unit test class dengan Carbon::setTestNow untuk jam dan mock closure untuk panggilan HTTP; mirip pengujian logika retry/backoff pada queue job.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
// Konstanta, kelas, dan fungsi dari service yang diuji:
import {
  DEFAULT_NUMES_CALL_TIMEOUT_MS,  // batas waktu panggilan bawaan (12 detik)
  MAX_NUMES_KEYS,  // maksimal kunci dalam kolam
  MIN_NUMES_CALL_MS,  // batas waktu minimum satu percobaan
  NUMES_BUDGET_SHARE,  // bagian anggaran total untuk Numes (40%)
  NUMES_COOLDOWN_AUTH_MS,  // pendinginan kunci yang ditolak autentikasi
  NUMES_COOLDOWN_RATE_MS,  // pendinginan kunci yang kena batas laju atau kredit
  NUMES_MAX_TOTAL_MS,  // batas total waktu Numes (15 detik)
  NUMES_MODEL_COOLDOWN_MS,  // pendinginan model yang lambat
  NumesBudget,  // anggaran waktu Numes
  NumesKeyPool,  // kolam kunci
  classifyNumesFailure,  // klasifikasi hasil gagal: ganti kunci atau tidak
  classifyTransportError,  // klasifikasi galat jaringan
  numesErrorType,  // baca jenis galat dari badan balasan
  numesPoolFor,  // ambil kolam bersama untuk daftar kunci
  parseNumesKeys,  // baca kunci dari env
  resetNumesPools,  // reset kolam bersama (untuk test)
  runWithNumesKeys,  // jalankan satu model dengan rotasi kunci
  type NumesReply,  // tipe balasan satu percobaan
} from '../services/numes-keys.ts'

/**
 * Kolam kunci Numes tanpa jaringan: attempt() diganti naskah, jam diganti jam palsu. Nilai kunci di sini palsu.
 * Salinan tes ini ada di worker/tests/numes-keys.test.ts dan applify-smart-job-applications/tests/numesKeys.test.ts.
 */

const K1 = 'nk-one-not-real'  // kunci palsu pertama
const K2 = 'nk-two-not-real'  // kunci palsu kedua
const K3 = 'nk-three-not-real'  // kunci palsu ketiga

// Pembantu: jam palsu yang bisa dimajukan manual, supaya tes pendinginan tidak menunggu waktu nyata.
function fakeClock() {
  let t = 1_000_000  // waktu awal
  return { now: () => t, advance: (ms: number) => (t += ms) }  // now() membaca t, advance() menambah t
}

// Perilaku: parseNumesKeys: urutan NUMES_API_KEY, _2, _3, lalu NUMES_API_KEYS; duplikat dibuang; maksimal sesuai batas.
test('parseNumesKeys: urutan NUMES_API_KEY, _2, _3, lalu NUMES_API_KEYS; duplikat dan kosong dibuang', () => {
  assert.deepEqual(parseNumesKeys({}), [])  // tanpa env: kosong
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY: K1 }), [K1])  // satu kunci
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY: K1, NUMES_API_KEY_2: K2, NUMES_API_KEY_3: K3 }), [K1, K2, K3])  // tiga kunci berurutan
  // kosong dan spasi diabaikan, kunci yang sama di dua variabel dihitung sekali
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY: '  ', NUMES_API_KEY_2: ` ${K2} `, NUMES_API_KEY_3: K2 }), [K2])
  // format daftar dipisah koma
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEYS: `${K1}, ${K2},,  ,${K3}` }), [K1, K2, K3])
  // gabungan: variabel tunggal lebih dulu, lalu daftar, tanpa duplikat
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY: K1, NUMES_API_KEYS: `${K1},${K2}` }), [K1, K2])
  // paling banyak MAX_NUMES_KEYS
  assert.equal(MAX_NUMES_KEYS, 5)
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEYS: 'a,b,c,d,e,f,g' }), ['a', 'b', 'c', 'd', 'e'])  // daftar dipisah koma, dipotong sesuai batas
  // tanpa NUMES_API_KEY: _2 sampai _5 tetap terbaca (setelan worker production 24 Nov 2026)
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY_2: K1, NUMES_API_KEY_3: K2, NUMES_API_KEY_4: K3 }), [K1, K2, K3])
  assert.deepEqual(parseNumesKeys({ NUMES_API_KEY: 'a', NUMES_API_KEY_2: 'b', NUMES_API_KEY_3: 'c', NUMES_API_KEY_4: 'd', NUMES_API_KEY_5: 'e' }), ['a', 'b', 'c', 'd', 'e'])  // duplikat dan campuran
})

// Perilaku: indeks awal berputar tiap panggilan (round-robin).
test('plan: indeks awal berputar tiap panggilan (round-robin)', () => {
  const pool = new NumesKeyPool([K1, K2, K3])  // kolam tiga kunci
  assert.deepEqual(pool.plan(), [0, 1, 2])  // panggilan pertama mulai dari kunci 0
  assert.deepEqual(pool.plan(), [1, 2, 0])  // berikutnya mulai dari kunci 1
  assert.deepEqual(pool.plan(), [2, 0, 1])  // lalu kunci 2
  assert.deepEqual(pool.plan(), [0, 1, 2])  // kembali ke 0
  assert.deepEqual(new NumesKeyPool([]).plan(), [])  // kolam kosong
  assert.deepEqual(new NumesKeyPool([K1]).plan(), [0])  // satu kunci
})

// Perilaku: kunci yang sedang didinginkan dilewati, putaran tetap merata, dan kunci kembali ikut setelah dingin berakhir.
test('plan: kunci yang sedang didinginkan dilewati, putaran tetap merata, dan kunci kembali setelah masa dingin', () => {
  const clock = fakeClock()  // jam palsu
  const pool = new NumesKeyPool([K1, K2, K3], clock.now)  // kolam dengan jam palsu
  pool.cool(0, 60_000)  // kunci 0 didinginkan 60 detik
  assert.equal(pool.isCooling(0), true)  // sedang dingin
  assert.deepEqual(pool.plan(), [1, 2])  // rencana tanpa kunci 0
  assert.deepEqual(pool.plan(), [2, 1])  // putaran bergeser
  assert.deepEqual(pool.plan(), [1, 2])  // kembali
  clock.advance(60_001)  // majukan jam melewati masa dingin
  assert.equal(pool.isCooling(0), false)  // tidak lagi dingin
  assert.equal(pool.coolingLeftMs(0), 0)  // sisa dingin nol
  assert.ok(pool.plan().includes(0))  // kunci 0 ikut rencana lagi
  // semua dingin: kosong
  pool.cool(0, 1000)
  pool.cool(1, 1000)  // dinginkan dua kunci lain
  pool.cool(2, 1000)
  assert.deepEqual(pool.plan(), [])  // semua dingin: rencana kosong
  assert.equal(pool.coolingLeftMs(1), 1000)  // sisa dingin terbaca
})

// Perilaku: numesPoolFor: daftar kunci yang sama berbagi satu kolam (putaran dan pendinginan bersama).
test('numesPoolFor: daftar kunci yang sama berbagi kolam (putaran dan pendinginan bertahan)', () => {
  resetNumesPools()  // reset kolam bersama
  const a = numesPoolFor([K1, K2])  // kolam pertama
  const b = numesPoolFor([K1, K2])  // kolam dari daftar sama
  assert.equal(a, b)  // objek yang sama
  assert.notEqual(a, numesPoolFor([K1]))  // daftar lain: kolam lain
  resetNumesPools()  // reset lagi
  assert.notEqual(a, numesPoolFor([K1, K2]))  // sesudah reset kolam baru
})

// Perilaku: numesErrorType membaca error.metadata.error_type dan tahan terhadap badan lain.
test('numesErrorType membaca error.metadata.error_type dan tahan terhadap badan lain', () => {
  assert.equal(numesErrorType({ error: { code: 402, message: 'x', metadata: { error_type: 'insufficient_credits' } } }), 'insufficient_credits')  // badan dengan metadata
  for (const body of [null, undefined, 'teks biasa', {}, { error: 'x' }, { error: { metadata: {} } }, { error: { metadata: { error_type: 5 } } }]) {  // badan aneh
    assert.equal(numesErrorType(body), null)  // hasil null
  }
})

// Perilaku: classifyNumesFailure: hanya 401/402/403/429 berganti kunci; 5xx, 408, kesalahan isi, dan blokir isi tidak.
test('classifyNumesFailure: hanya 401/402/403/429 berganti kunci; 5xx, 408, kesalahan permintaan, dan blokir isi tidak', () => {
  const v = (status: number, extra: Partial<NumesReply> = {}) => classifyNumesFailure({ status, ...extra })  // pembantu: klasifikasi status dengan tambahan
  assert.deepEqual(v(401), { rotate: true, coolMs: NUMES_COOLDOWN_AUTH_MS, slow: false })  // 401: ganti kunci, dingin lama
  assert.deepEqual(v(402), { rotate: true, coolMs: NUMES_COOLDOWN_RATE_MS, slow: false })  // 402: ganti kunci, dingin sedang
  assert.deepEqual(v(402, { errorType: 'funding_held' }), { rotate: true, coolMs: NUMES_COOLDOWN_RATE_MS, slow: false })  // 402 dana tertahan: ganti kunci
  assert.deepEqual(v(403), { rotate: true, coolMs: NUMES_COOLDOWN_AUTH_MS, slow: false })  // 403: ganti kunci
  assert.deepEqual(v(403, { errorType: 'verified_email_required' }), { rotate: true, coolMs: NUMES_COOLDOWN_AUTH_MS, slow: false })  // 403 email belum terverifikasi: ganti kunci
  // isi diblokir kebijakan: kunci lain gagal sama, dan kunci ini tidak boleh didinginkan
  assert.deepEqual(v(403, { errorType: 'input_blocked' }), { rotate: false, coolMs: 0, slow: false })
  assert.deepEqual(v(403, { errorType: 'cors_forbidden' }), { rotate: false, coolMs: 0, slow: false })  // 403 CORS: bukan masalah kunci
  assert.deepEqual(v(429), { rotate: true, coolMs: 60_000, slow: false })  // 429: dingin 60 detik
  assert.deepEqual(v(429, { retryAfter: '7' }), { rotate: true, coolMs: 7_000, slow: false })  // 429 dengan Retry-After 7 detik
  assert.deepEqual(v(429, { retryAfter: 0 }), { rotate: true, coolMs: 1_000, slow: false }, 'batas bawah 1 detik')  // Retry-After 0 dijepit ke 1 detik
  assert.deepEqual(v(429, { retryAfter: '86400' }), { rotate: true, coolMs: 300_000, slow: false }, 'batas atas 5 menit')  // Retry-After sangat besar dijepit
  assert.deepEqual(v(429, { retryAfter: 'bukan angka atau tanggal' }), { rotate: true, coolMs: 60_000, slow: false })  // Retry-After tidak terbaca: bawaan
  // galat server dan batas waktu server adalah soal modelnya, bukan kuncinya: kunci lain tidak menolong
  for (const status of [500, 502, 503, 504]) assert.deepEqual(v(status), { rotate: false, coolMs: 0, slow: false })
  assert.deepEqual(v(408, { errorType: 'timeout' }), { rotate: false, coolMs: 0, slow: true })  // 408 timeout: model lambat
  assert.deepEqual(v(408), { rotate: false, coolMs: 0, slow: true })  // 408 tanpa jenis: model lambat
  assert.deepEqual(v(408, { errorType: 'cancelled' }), { rotate: false, coolMs: 0, slow: false })  // 408 dibatalkan
  for (const status of [400, 404, 413, 415, 422]) assert.deepEqual(v(status), { rotate: false, coolMs: 0, slow: false })  // status 400-an lain: bukan masalah kunci
})

// Perilaku: classifyTransportError: batas waktu, tidak terjangkau, dan galat jaringan lain dibedakan.
test('classifyTransportError: batas waktu, tidak terjangkau, dan galat jaringan lain', () => {
  assert.equal(classifyTransportError(Object.assign(new Error('x'), { code: 'ECONNABORTED' })), 'timeout')  // kode ECONNABORTED = batas waktu
  assert.equal(classifyTransportError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'timeout')  // nama TimeoutError = batas waktu
  assert.equal(classifyTransportError(new Error('timeout of 25000ms exceeded')), 'timeout')  // pesan timeout = batas waktu
  assert.equal(classifyTransportError(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), 'unreachable')  // DNS tidak ketemu = tidak terjangkau
  assert.equal(classifyTransportError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'unreachable')  // koneksi ditolak = tidak terjangkau
  assert.equal(classifyTransportError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'network')  // koneksi putus = galat jaringan
  assert.equal(classifyTransportError(null), 'network')  // galat kosong = galat jaringan
})

// ───────────────────────────────────────────────────────────── runWithNumesKeys

// Pembantu: harness: kolam dengan jam palsu dan fungsi attempt palsu yang menjawab menurut skrip per kunci.
function harness(keys: string[], script: Record<string, NumesReply | Error | ((n: number) => NumesReply | Error)>) {
  const clock = fakeClock()  // jam palsu
  const pool = new NumesKeyPool(keys, clock.now)  // kolam
  const used: number[] = []  // indeks kunci yang dicoba
  const logs: string[] = []  // catatan log
  const counts: Record<string, number> = {}  // hitung percobaan per kunci
  const attempt = async (key: string, index: number) => {  // percobaan palsu
    used.push(index)  // catat indeks
    counts[key] = (counts[key] ?? 0) + 1  // hitung
    let reply = script[key] ?? { status: 200 }  // jawaban menurut skrip, default 200
    if (typeof reply === 'function') reply = reply(counts[key])  // skrip bisa berupa fungsi
    if (reply instanceof Error) throw reply  // galat dilempar
    return reply  // kembalikan jawaban
  }
  return { clock, pool, used, logs, attempt, run: () => runWithNumesKeys(pool, attempt, { label: 'numes:test/model:free', log: (l) => logs.push(l) }) }  // alat uji dan pemicu jalannya
}

// Perilaku: kunci pertama berhasil, kunci lain tidak disentuh.
test('run: kunci pertama berhasil, kunci lain tidak disentuh', async () => {
  const h = harness([K1, K2, K3], {})  // tiga kunci tanpa skrip
  const out = await h.run()  // jalankan
  assert.equal(out.reply?.status, 200)  // 200 OK
  assert.equal(out.keyIndex, 0)  // dari kunci 0
  assert.deepEqual(h.used, [0])  // hanya kunci 0 dicoba
  assert.deepEqual(h.logs, [])  // tanpa log
})

// Tabel: status yang berarti masalah kunci (429, 402, 401, 403) menghasilkan percobaan ulang pada kunci berikutnya.
for (const [status, extra] of [
  [429, { retryAfter: '5' }],
  [402, { errorType: 'insufficient_credits' }],
  [401, { errorType: 'invalid_credentials' }],
  [403, { errorType: 'verified_email_required' }],
] as Array<[number, Partial<NumesReply>]>) {
  test(`run: ${status} pada kunci pertama = model yang sama dicoba lagi dengan kunci berikutnya`, async () => {  // satu test per status
    const h = harness([K1, K2, K3], { [K1]: { status, ...extra } })  // kunci pertama gagal
    const out = await h.run()  // jalankan
    assert.equal(out.reply?.status, 200)  // kunci kedua berhasil
    assert.deepEqual(h.used, [0, 1])  // dua percobaan
    assert.equal(out.keyIndex, 1)  // kunci yang dipakai: 1
    assert.match(h.logs[0], /key 1\/3 -> HTTP \d{3}/)  // log menyebut kunci 1 dari 3
    assert.match(h.logs[0], /trying next key/)  // log menyebut mencoba kunci berikutnya
  })
}

// Tabel: galat server (500, 503) melepas model itu; kunci berikutnya tidak dicoba.
for (const [status, extra] of [
  [500, {}],
  [503, { errorType: 'service_unavailable' }],
] as Array<[number, Partial<NumesReply>]>) {
  test(`run: ${status} (galat server) melepas model itu, kunci berikutnya TIDAK dicoba`, async () => {  // satu test per status
    const h = harness([K1, K2, K3], { [K1]: { status, ...extra } })  // kunci pertama gagal
    const out = await h.run()  // jalankan
    assert.equal(out.reply?.status, status)  // balasan gagal diteruskan
    assert.deepEqual(h.used, [0])  // hanya satu percobaan
    assert.match(h.logs[0], /not caused by the key/)  // log: bukan salah kunci
    assert.equal(h.pool.modelCoolingLeftMs('numes:test/model:free'), 0, '5xx tidak mendinginkan model')  // 5xx tidak mendinginkan model
  })
}

// Perilaku: batas waktu pada kunci pertama melepas model; kunci kedua tidak dicoba.
test('run: batas waktu pada kunci pertama = model dilepas, kunci kedua TIDAK dicoba', async () => {
  const slow = Object.assign(new Error('timeout of 12000ms exceeded'), { code: 'ECONNABORTED' })  // galat batas waktu
  const h = harness([K1, K2], { [K1]: slow })  // kunci pertama lambat
  const out = await h.run()  // jalankan
  assert.equal(out.reply, null)  // tanpa balasan
  assert.equal(out.error, slow)  // galat diteruskan
  assert.equal(out.attempts, 1)  // satu percobaan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  assert.match(h.logs[0], /key 1\/2 -> timeout, giving up on this model/)  // log: menyerah pada model ini
  assert.doesNotMatch(h.logs.join('\n'), /trying next key/)  // tidak mencoba kunci berikutnya
})

// Perilaku: TimeoutError dari fetch (AbortSignal.timeout) juga melepas model dan mendinginkannya.
test('run: TimeoutError dari fetch (AbortSignal.timeout) juga melepas model dan mendinginkannya', async () => {
  const h = harness([K1, K2, K3], { [K1]: new DOMException('The operation timed out.', 'TimeoutError') })  // galat dari fetch
  const out = await h.run()  // jalankan
  assert.equal(out.reply, null)  // tanpa balasan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  assert.equal(h.pool.modelCoolingLeftMs('numes:test/model:free'), NUMES_MODEL_COOLDOWN_MS)  // model didinginkan
})

// Perilaku: galat sambungan (bukan batas waktu) melepas model tanpa mencoba kunci lain dan tanpa mendinginkan model.
test('run: galat sambungan (bukan batas waktu) melepas model tanpa mencoba kunci lain dan tanpa mendinginkan model', async () => {
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })  // koneksi putus
  const h = harness([K1, K2], { [K1]: reset })  // kunci pertama putus
  const out = await h.run()  // jalankan
  assert.equal(out.error, reset)  // galat diteruskan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  assert.equal(h.pool.modelCoolingLeftMs('numes:test/model:free'), 0)  // model tidak didinginkan
})

// Perilaku: 408 dari server = model lambat: dilepas dan didinginkan, kunci lain tidak dicoba.
test('run: 408 dari server = model lambat: dilepas dan didinginkan, kunci lain tidak dicoba', async () => {
  const h = harness([K1, K2], { [K1]: { status: 408, errorType: 'timeout' } })  // kunci pertama menjawab 408
  const out = await h.run()  // jalankan
  assert.equal(out.reply?.status, 408)  // balasan 408 diteruskan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  assert.equal(h.pool.modelCoolingLeftMs('numes:test/model:free'), NUMES_MODEL_COOLDOWN_MS)  // model didinginkan
  assert.match(h.logs[0], /giving up on this model/)  // log: menyerah pada model ini
})

// Perilaku: model yang kena batas waktu dilewati tanpa percobaan sampai pendinginannya habis.
test('run: model yang kena batas waktu dilewati tanpa percobaan sampai pendinginannya selesai (5 menit), lalu dicoba lagi', async () => {
  const slow = Object.assign(new Error('timeout'), { code: 'ECONNABORTED' })  // galat batas waktu
  const h = harness([K1, K2], { [K1]: slow, [K2]: slow })  // dua kunci lambat
  const first = await h.run()  // panggilan pertama
  assert.equal(first.error, slow)  // galat diteruskan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  h.used.length = 0  // kosongkan catatan
  h.logs.length = 0  // kosongkan log
  h.clock.advance(60_000)  // majukan jam 60 detik
  const second = await h.run()  // panggilan kedua pada model yang sama
  assert.deepEqual([second.reply, second.error, second.attempts, second.skipped], [null, null, 0, 'model_cooling'])  // tanpa balasan, galat, dan percobaan; dilewati karena dingin
  assert.deepEqual(h.used, [], 'tidak ada panggilan jaringan selama model didinginkan')  // tidak ada panggilan jaringan
  assert.match(h.logs[0], /too slow, cooling down 240s more, skipping/)  // log: terlalu lambat, dilewati
  // model lain di kolam yang sama tidak terpengaruh
  const other = await runWithNumesKeys(h.pool, async (_k, i) => (h.used.push(i), { status: 200 }), { label: 'numes:other/model:free', log: () => {} })
  assert.equal(other.reply?.status, 200)  // model lain tetap berjalan
  // sesudah 5 menit model dicoba lagi
  h.clock.advance(NUMES_MODEL_COOLDOWN_MS)
  h.used.length = 0  // setelah dingin selesai
  await h.run()  // jalankan
  assert.equal(h.used.length, 1)  // dicoba lagi
})

// Perilaku: 429 pada semua kunci tidak mendinginkan modelnya (itu urusan kunci).
test('run: 429 pada semua kunci tidak mendinginkan modelnya (itu urusan kunci)', async () => {
  const h = harness([K1, K2], { [K1]: { status: 429 }, [K2]: { status: 429 } })  // dua kunci kena 429
  await h.run()  // jalankan
  assert.equal(h.pool.modelCoolingLeftMs('numes:test/model:free'), 0)  // model tidak dingin
})

// Perilaku: percobaan menerima batas waktu: bawaan 12 detik, callTimeoutMs, dan limit dari anggaran.
test('run: attempt menerima batas waktu: bawaan 12 detik, callTimeoutMs, dan limitMs (sisa anggaran pemanggil) yang lebih kecil', async () => {
  const seen: number[] = []  // batas waktu yang diterima
  const go = (extra: Record<string, unknown>) => {  // pembantu: jalankan dengan opsi
    seen.length = 0  // kosongkan catatan
    return runWithNumesKeys(new NumesKeyPool([K1]), async (_k, _i, ms) => (seen.push(ms), { status: 200 }), { label: 'x', log: () => {}, ...extra })
  }
  assert.equal(DEFAULT_NUMES_CALL_TIMEOUT_MS, 12_000)  // bawaan 12 detik
  const all: number[] = []  // penampung
  for (const extra of [{}, { callTimeoutMs: 7_000 }, { callTimeoutMs: 20_000, limitMs: () => 9_000 }, { limitMs: () => 30_000 }]) {  // empat konfigurasi
    await go(extra)  // jalankan
    all.push(seen[0])  // simpan batas
  }
  assert.deepEqual(all, [12_000, 7_000, 9_000, 12_000])  // hasil batas waktu
  // pemanggil bilang waktunya habis: tidak ada percobaan
  const none = await go({ limitMs: () => 0 })
  assert.deepEqual([none.attempts, none.skipped], [0, 'budget'])  // tanpa anggaran: tidak ada percobaan
})

// ───────────────────────────────────────────────────────────── NumesBudget

// Perilaku: NumesBudget: batas = min(15 detik, 40% anggaran total); tanpa anggaran total pakai 15 detik.
test('NumesBudget: batas = min(15 detik, 40% anggaran total); tanpa anggaran total hanya batas tetap', () => {
  assert.equal(NUMES_MAX_TOTAL_MS, 15_000)  // maksimal 15 detik
  assert.equal(NUMES_BUDGET_SHARE, 0.4)  // bagian 40%
  assert.equal(new NumesBudget({ totalBudgetMs: 34_000 }).limitMs, 13_600, 'Edge generate-application: 40% dari 34 detik')  // anggaran 34 detik: 13,6 detik
  assert.equal(new NumesBudget({ totalBudgetMs: 100_000 }).limitMs, 15_000, 'green-career-assessment: batas tetap 15 detik')  // anggaran besar dijepit 15 detik
  assert.equal(new NumesBudget({ totalBudgetMs: 10_000 }).limitMs, 4_000)  // anggaran 10 detik: 4 detik
  assert.equal(new NumesBudget({}).limitMs, 15_000)  // tanpa anggaran: 15 detik
  assert.equal(new NumesBudget({ totalBudgetMs: 0 }).limitMs, 0)  // anggaran nol: nol
  assert.equal(new NumesBudget({ totalBudgetMs: 34_000, share: 0.5, maxTotalMs: 20_000 }).limitMs, 17_000)  // opsi share dan maxTotalMs dapat diubah
})

// Perilaku: callTimeoutMs dipangkas ke sisa anggaran dan 0 bila sisa terlalu kecil.
test('NumesBudget: callTimeoutMs dipangkas ke sisa anggaran dan 0 bila sisa terlalu sedikit untuk satu panggilan', () => {
  let t = 0  // jam palsu
  const b = new NumesBudget({ totalBudgetMs: 34_000, clock: () => t })  // anggaran 34 detik
  assert.equal(b.callTimeoutMs(12_000), 12_000)  // sisa cukup: 12 detik penuh
  b.spend(12_000)  // belanjakan 12 detik
  assert.equal(b.spentMs, 12_000)  // terpakai
  assert.equal(b.remainingMs, 1_600)  // sisa 1,6 detik
  assert.equal(MIN_NUMES_CALL_MS, 4_000)  // batas minimum satu percobaan
  assert.equal(b.callTimeoutMs(12_000), 0, 'sisa 1,6 detik < 4 detik: dilewati')  // sisa < minimum: dilewati
  const c = new NumesBudget({ totalBudgetMs: 100_000 })  // anggaran besar
  c.spend(9_000)  // belanjakan 9 detik
  assert.equal(c.callTimeoutMs(12_000), 6_000, 'sisa 6 detik: percobaan dipangkas ke 6 detik')  // sisa 6 detik: dipangkas
  // batas per percobaan yang lebih kecil dari ambang minimum tetap bisa dipakai
  const d = new NumesBudget({ totalBudgetMs: 100_000 })
  assert.equal(d.callTimeoutMs(2_000), 2_000)  // batas minimum kecil
  d.spend(14_000)  // belanjakan 14 detik
  assert.equal(d.callTimeoutMs(2_000), 0, 'sisa 1 detik < 2 detik')  // sisa < 2 detik: dilewati
  d.spend(-5)  // nilai negatif
  assert.equal(d.spentMs, 14_000, 'nilai negatif diabaikan')  // diabaikan
})

// Perilaku: bila Numes lambat di semua entri, jatah Numes habis dan entri berikutnya dilewati tanpa panggilan.
test('run: Numes lambat di semua entri = jatah Numes habis, entri berikutnya dilewati tanpa percobaan (Gemini tidak terdesak)', async () => {
  const slow = Object.assign(new Error('timeout of 12000ms exceeded'), { code: 'ECONNABORTED' })  // galat batas waktu
  let t = 0  // jam palsu
  const budget = new NumesBudget({ totalBudgetMs: 34_000, clock: () => t })  // anggaran
  const pool = new NumesKeyPool([K1, K2, K3])  // tiga kunci
  const used: string[] = []  // catatan percobaan
  const logs: string[] = []  // catatan log
  const call = (label: string) =>  // pembantu: panggil dengan label model
    runWithNumesKeys(  // jalankan
      pool,  // kolam
      async (_key, index, timeoutMs) => {  // percobaan palsu
        used.push(`${label} key${index + 1} ${timeoutMs}ms`)  // catat model, kunci, dan batas
        t += timeoutMs // tiap percobaan memakai seluruh batas waktunya
        throw slow  // selalu lambat
      },
      { label, budget, log: (l) => logs.push(l) }  // opsi: label, anggaran, log
    )
  const glm = await call('numes:glm:free')  // model pertama lambat
  assert.equal(glm.error, slow)  // galat diteruskan
  const deepseek = await call('numes:deepseek:free')  // model kedua
  assert.deepEqual(used, ['numes:glm:free key1 12000ms'], 'model kedua tidak memanggil jaringan sama sekali')  // model kedua tidak dipanggil
  assert.deepEqual([deepseek.reply, deepseek.error, deepseek.attempts, deepseek.skipped], [null, null, 0, 'budget'])  // dilewati karena anggaran habis
  assert.ok(t <= 13_600, `Numes memakai ${t} ms, lebih dari jatahnya`)  // Numes tidak melewati jatahnya
  assert.ok(34_000 - t >= 20_000, 'sisa anggaran total cukup untuk satu panggilan Gemini penuh (20 detik)')  // sisa anggaran total cukup untuk model lain
  assert.match(logs.at(-1)!, /Numes time budget used up, skipping/)  // log: jatah waktu Numes habis
})

// Perilaku: sisa jatah Numes memangkas batas waktu percobaan, dan percobaan berikutnya dihentikan bila habis.
test('run: jatah Numes yang tersisa memangkas batas waktu percobaan, dan percobaan tambahan tidak melewati jatah', async () => {
  let t = 0  // jam palsu
  const budget = new NumesBudget({ totalBudgetMs: 34_000, clock: () => t })  // anggaran
  const pool = new NumesKeyPool([K1, K2, K3])  // tiga kunci
  const seen: number[] = []  // catatan batas
  const out = await runWithNumesKeys(  // jalankan
    pool,  // kolam
    async (_key, _index, timeoutMs) => {  // percobaan palsu
      seen.push(timeoutMs)  // catat batas
      t += 6_000 // 429 setelah 6 detik, tiap kali
      return { status: 429 }  // selalu 429
    },
    { label: 'x', budget, log: () => {} }  // opsi
  )
  // 13,6 detik: percobaan 1 (12 detik, memakai 6), percobaan 2 (7,6 detik, memakai 6), sisa 1,6 detik < 4 detik: berhenti
  assert.deepEqual(seen, [12_000, 7_600])
  assert.equal(out.reply?.status, 429)  // balasan terakhir 429
  assert.equal(out.attempts, 2)  // dua percobaan
})

// Perilaku: server tidak terjangkau berhenti di kunci pertama (kunci lain pasti gagal sama).
test('run: server tidak terjangkau = berhenti di kunci pertama (kunci lain gagal sama)', async () => {
  const down = Object.assign(new Error('getaddrinfo ENOTFOUND api.numes.ai'), { code: 'ENOTFOUND' })  // galat DNS
  const h = harness([K1, K2], { [K1]: down })  // kunci pertama gagal
  const out = await h.run()  // jalankan
  assert.equal(out.error, down)  // galat diteruskan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
})

// Perilaku: bila semua kunci gagal, jawaban gagal terakhir dikembalikan agar pemanggil bisa memutuskan.
test('run: semua kunci gagal mengembalikan jawaban gagal terakhir, supaya pemanggil pindah ke model berikutnya', async () => {
  const h = harness([K1, K2, K3], { [K1]: { status: 429 }, [K2]: { status: 402 }, [K3]: { status: 503 } })  // 429, 402, lalu 503
  const out = await h.run()  // jalankan
  assert.equal(out.reply?.status, 503)  // balasan terakhir
  assert.equal(out.error, null)  // tanpa galat
  assert.equal(out.attempts, 3)  // tiga percobaan
  assert.deepEqual(h.used, [0, 1, 2])  // semua kunci dicoba
})

// Perilaku: 400 atau blokir isi tidak berganti kunci dan tidak mendinginkan kunci.
test('run: 400 atau blokir isi tidak berganti kunci dan tidak mendinginkan kunci', async () => {
  const h = harness([K1, K2], { [K1]: { status: 403, errorType: 'input_blocked' } })  // 403 input diblokir
  const out = await h.run()  // jalankan
  assert.equal(out.reply?.status, 403)  // balasan diteruskan
  assert.deepEqual(h.used, [0])  // hanya kunci 0
  assert.equal(h.pool.isCooling(0), false)  // kunci tidak dingin
  assert.match(h.logs[0], /not caused by the key/)  // log: bukan salah kunci
  const bad = harness([K1, K2], { [K1]: { status: 400, errorType: 'invalid_request' } })  // 400 permintaan salah
  assert.equal((await bad.run()).reply?.status, 400)  // balasan 400
  assert.deepEqual(bad.used, [0])  // hanya kunci 0
})

// Perilaku: 429 mendinginkan kunci 60 detik; panggilan berikutnya melewatinya, lalu kunci dicoba lagi.
test('run: 429 mendinginkan kunci 60 detik; panggilan berikutnya melewatinya, lalu kunci kembali', async () => {
  const h = harness([K1, K2, K3], { [K1]: { status: 429 }, [K2]: { status: 429 } })
  await h.run() // K1 429, K2 429, K3 ok
  assert.deepEqual(h.used, [0, 1, 2])  // tiga kunci dicoba
  assert.equal(h.pool.isCooling(0), true)  // kunci 0 dingin
  assert.equal(h.pool.isCooling(1), true)  // kunci 1 dingin
  h.used.length = 0  // kosongkan catatan
  await h.run()  // jalankan lagi
  assert.deepEqual(h.used, [2], 'K1 dan K2 dilewati selama pendinginan')  // kunci 0 dan 1 dilewati
  h.clock.advance(NUMES_COOLDOWN_RATE_MS + 1)  // majukan jam melewati masa dingin
  h.used.length = 0  // kosongkan catatan
  await h.run()  // jalankan lagi
  assert.equal(h.used[0], 0, 'K1 dicoba lagi setelah masa dingin berakhir')  // kunci 0 dicoba lagi
})

// Perilaku: 402 mendinginkan 60 detik, 401 lebih lama (kunci dicabut).
test('run: 402 mendinginkan 60 detik, 401 mendinginkan lebih lama (kunci dicabut)', async () => {
  const h = harness([K1, K2, K3], { [K1]: { status: 402 }, [K2]: { status: 401 } })  // kunci 0: 402, kunci 1: 401
  await h.run()  // jalankan
  assert.equal(h.pool.coolingLeftMs(0), NUMES_COOLDOWN_RATE_MS)  // dingin 402
  assert.equal(h.pool.coolingLeftMs(1), NUMES_COOLDOWN_AUTH_MS)  // dingin 401 lebih lama
})

// Perilaku: Retry-After dipakai sebagai lama pendinginan.
test('run: Retry-After dipakai sebagai lama pendinginan', async () => {
  const h = harness([K1, K2], { [K1]: { status: 429, retryAfter: '12' } })  // 429 dengan Retry-After 12
  await h.run()  // jalankan
  assert.equal(h.pool.coolingLeftMs(0), 12_000)  // dingin 12 detik
})

// Perilaku: tanpa kunci atau semua kunci dingin tidak ada panggilan dan hasil kosong.
test('run: tanpa kunci atau semua kunci dingin = tidak ada panggilan, hasil kosong dan log jelas', async () => {
  const none = harness([], {})  // tanpa kunci
  const out = await none.run()  // jalankan
  assert.deepEqual([out.reply, out.error, out.keyIndex, out.attempts], [null, null, null, 0])  // semua hasil kosong
  assert.deepEqual(none.used, [])  // tidak ada panggilan
  assert.match(none.logs[0], /no Numes key configured/)  // log: tidak ada kunci dikonfigurasi
  const cold = harness([K1, K2], {})  // semua kunci dingin
  cold.pool.cool(0, 5000)  // kunci 0 dingin
  cold.pool.cool(1, 5000)  // kunci 1 dingin
  await cold.run()  // jalankan
  assert.deepEqual(cold.used, [])  // tidak ada panggilan
  assert.match(cold.logs[0], /cooling down/)  // log: sedang dingin
})

// Perilaku: canContinue=false menghentikan percobaan tambahan (anggaran waktu habis).
test('run: canContinue=false menghentikan percobaan tambahan (anggaran waktu habis)', async () => {
  const h = harness([K1, K2, K3], { [K1]: { status: 429 } })  // kunci pertama 429
  let budget = true  // izin lanjut
  const out = await runWithNumesKeys(  // jalankan
    h.pool,  // kolam
    async (key, index) => {  // percobaan palsu
      h.used.push(index)  // catat indeks
      budget = false // waktu habis sesudah percobaan pertama
      return { status: 429 }  // 429
    },
    { label: 'x', log: () => {}, canContinue: () => budget }  // izin lanjut dicabut
  )
  assert.equal(out.reply?.status, 429)  // balasan 429
  assert.deepEqual(h.used, [0])  // hanya kunci 0
})

// Perilaku: log hanya memuat nomor kunci, tidak pernah nilainya.
test('run: log hanya memuat nomor kunci, tidak pernah nilainya', async () => {
  const h = harness([K1, K2, K3], {  // tiga kunci dengan tiga jenis kegagalan
    [K1]: { status: 429, retryAfter: '3' },  // 429
    [K2]: { status: 401 },  // 401
    [K3]: Object.assign(new Error(`socket hang up (Bearer ${K3})`), { code: 'ECONNRESET' }),  // galat jaringan yang pesannya memuat nilai kunci
  })
  await h.run()  // jalankan
  assert.ok(h.logs.length >= 3)  // minimal tiga baris log
  const all = h.logs.join('\n')  // gabungan log
  for (const key of [K1, K2, K3]) assert.ok(!all.includes(key), `log memuat nilai kunci: ${all}`)  // nilai kunci tidak ada di log
  assert.match(all, /key 1\/3/)  // nomor kunci 1
  assert.match(all, /key 2\/3/)  // nomor kunci 2
  assert.match(all, /key 3\/3/)  // nomor kunci 3
})

// Perilaku: classifyTransportError: axios dibatalkan AbortSignal (ERR_CANCELED) dikenali.
test('classifyTransportError: axios dibatalkan AbortSignal (ERR_CANCELED / CanceledError) dihitung batas waktu', () => {
  assert.equal(classifyTransportError({ code: 'ERR_CANCELED', name: 'CanceledError', message: 'canceled' }), 'timeout')  // kode ERR_CANCELED
  assert.equal(classifyTransportError({ name: 'CanceledError', message: 'canceled' }), 'timeout')  // nama CanceledError
  assert.equal(classifyTransportError({ code: 'ECONNRESET', message: 'socket hang up' }), 'network')  // koneksi putus tetap galat jaringan
})
