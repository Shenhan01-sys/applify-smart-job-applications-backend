// Tes untuk api/routes/llm-keys.ts: rute penyimpanan kunci API milik pengguna (BYOK, bawa kunci sendiri) untuk penyedia LLM seperti Anthropic dan OpenAI.
// Jenis: integrasi HTTP. Aplikasi Fastify dibangun per tes dan dipanggil lewat app.inject (tanpa port), database FakeDb di memori, panggilan ke penyedia dipalsukan dengan fetch tiruan.
// Yang dijaga: kunci tersimpan terenkripsi, tidak pernah bocor ke respons atau log, tiap pengguna hanya melihat kuncinya sendiri, ada persetujuan data, pembatas percobaan, dan kode galat yang tetap.
// Jalankan: npx tsx --test tests/llm-keys-route.test.ts
// Padanan Laravel: feature test PHPUnit/Pest pada controller dengan Http::fake() untuk penyedia, RefreshDatabase untuk tabel, actingAs($user) untuk login, dan RateLimiter untuk pembatas percobaan.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'  // assert ketat (equal berarti ===, deepEqual membandingkan isi)
import Fastify from 'fastify'  // Fastify: kerangka HTTP yang diuji tanpa membuka port
import { FakeDb } from './helpers/fakeDb.ts'  // database Supabase palsu di memori
import { decryptByokKey, encryptByokKey } from '../services/byok-crypto.ts'  // fungsi enkripsi dan dekripsi kunci pengguna
import { createAttemptLimiter } from '../services/byok-guard.ts'  // pembuat pembatas percobaan per pengguna
import { llmKeysRoutes, LLM_KEYS_TABLE } from '../api/routes/llm-keys.ts'  // plugin rute yang diuji dan nama tabel penyimpannya

// Rahasia enkripsi uji: cukup panjang untuk lolos pemeriksaan panjang minimal, hanya dipakai di tes ini.
const SECRET = 'route-test-byok-secret-0123456789-abcdefghijkl'
const KEY = 'sk-ant-test-' + 'A1b2C3d4E5'.repeat(4) // fake: 52 characters
const KEY2 = 'sk-ant-test-' + 'Q9w8E7r6T5'.repeat(4)  // kunci kedua berbentuk Anthropic, untuk menguji penggantian kunci
const OPENAI_KEY = 'test-openai-' + 'Zz9Yy8Xx7W'.repeat(3)  // kunci uji berbentuk OpenAI, juga dipakai untuk penyedia lain
const PROVIDER_TEXT = 'provider text that must never be used'  // teks galat dari penyedia; tidak boleh muncul di respons atau log
const T0 = Date.parse('2026-11-23T10:00:00.000Z')  // jam tetap uji: 23 Nov 2026 pukul 10.00 UTC
const ENABLED = { BYOK_ENABLED: 'true' }  // env yang menyalakan fitur BYOK
const ALL_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zhipu', 'qwen', 'mimo', 'numes', 'crowllm']  // semua id penyedia yang dikenali rute
const UNVERIFIED = ['zhipu', 'qwen']  // penyedia yang belum diverifikasi: PUT ditolak
const VERIFIED_IDS = ALL_PROVIDERS.filter((id) => !UNVERIFIED.includes(id))  // penyedia terverifikasi, yang boleh disimpan
/** Providers without a default model: a PUT must name one. */
const NEEDS_MODEL = ['openai', 'crowllm']

let keepSecret: string | undefined  // nilai asli env enkripsi, untuk dipulihkan
before(() => {  // sebelum semua tes (setara beforeAll)
  keepSecret = process.env.BYOK_ENCRYPTION_KEY  // simpan nilai asli
  process.env.BYOK_ENCRYPTION_KEY = SECRET  // pasang rahasia uji
})
after(() => {  // sesudah semua tes (setara afterAll)
  if (keepSecret === undefined) delete process.env.BYOK_ENCRYPTION_KEY  // tidak ada sebelumnya: hapus lagi
  else process.env.BYOK_ENCRYPTION_KEY = keepSecret  // ada: kembalikan
})

// ---------------------------------------------------------------- harness

interface FetchCall {  // catatan satu panggilan fetch ke penyedia
  url: string  // alamat yang dituju
  headers: Record<string, string>  // header yang dikirim (tempat kunci berada)
  redirect?: string  // mode redirect yang dipakai
}

/** Fake provider: answers with `status` (or throws when it is an Error). Records every call. */
function makeProvider(status: number | Error = 200) {
  const state = { status, calls: [] as FetchCall[] }  // status bisa diubah di tengah tes; calls mencatat tiap permintaan
  const fetchImpl = (async (url: any, init: any) => {  // fetch palsu pengganti fetch asli
    state.calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) }, redirect: init?.redirect })  // catat alamat, header, dan mode redirect
    if (state.status instanceof Error) throw state.status  // status berupa Error: simulasi jaringan putus
    return new Response(JSON.stringify({ error: { message: PROVIDER_TEXT } }), { status: state.status })  // jawab dengan status skrip dan teks penyedia (yang tidak boleh bocor)
  }) as typeof fetch  // dipaksa bertipe fetch
  return { state, fetchImpl }  // kembalikan keadaan dan fetch palsu
}

/** Wraps a FakeDb and records the column list of every select(), to prove key_encrypted is not read needlessly. */
function spy(db: FakeDb) {
  const selects: Array<{ table: string; cols: string | undefined }> = []  // catatan kolom yang diminta tiap select
  return {
    selects,  // dikembalikan agar tes bisa memeriksanya
    db: {  // db pembungkus yang diberikan ke rute
      from(table: string) {  // tiap akses tabel lewat sini
        const q: any = db.from(table)  // query asli dari FakeDb
        const select = q.select.bind(q)  // ikat select asli
        q.select = (cols?: string, o?: any) => {  // ganti select dengan versi yang mencatat
          selects.push({ table, cols })  // catat tabel dan kolom
          return select(cols, o)  // teruskan ke select asli
        }
        return q  // kembalikan query yang sudah dibungkus
      },
    },
  }
}

interface BuildOptions {  // opsi yang bisa diubah per tes
  db?: FakeDb  // database awal
  env?: Record<string, string | undefined>  // variabel lingkungan (flag BYOK)
  provider?: ReturnType<typeof makeProvider>  // penyedia palsu
  limiter?: ReturnType<typeof createAttemptLimiter>  // pembatas percobaan suntikan
  clock?: { now: number }  // jam yang bisa dimajukan
}

// Pembantu: bangun aplikasi Fastify berisi rute llm-keys dengan semua dependensi palsu.
async function build(o: BuildOptions = {}) {
  const lines: string[] = []  // penampung baris log
  const db = o.db ?? new FakeDb()  // database bawaan kosong
  const provider = o.provider ?? makeProvider(200)  // penyedia bawaan menjawab 200
  const clock = o.clock ?? { now: T0 }  // jam tetap
  const watched = spy(db)  // pembungkus pencatat select
  const app = Fastify({ logger: { level: 'trace', stream: { write: (s: string) => void lines.push(s) } } })  // logger menulis ke penampung agar kebocoran bisa diperiksa
  // Same position as the real auth middleware: a preHandler hook of the parent scope. The test user comes from a header.
  app.addHook('preHandler', async (req) => {
    const id = req.headers['x-test-user']  // id pengguna dibaca dari header uji
    if (typeof id === 'string' && id) (req as any).user = { id }  // pasang pengguna palsu di request (pengganti login)
  })
  await app.register(llmKeysRoutes, {  // daftarkan rute dengan dependensi suntikan
    prefix: '/api/llm-keys',  // awalan alamat
    db: watched.db,  // database pembungkus
    fetchImpl: provider.fetchImpl,  // fetch palsu
    now: () => clock.now,  // jam suntikan
    env: o.env ?? ENABLED,  // env: bawaan fitur menyala
    ...(o.limiter ? { limiter: o.limiter } : {}),  // pembatas hanya bila disuntikkan
  })
  return { app, db, provider, clock, selects: watched.selects, logs: () => lines.join('') }  // kembalikan semua yang dibutuhkan tes
}

type Built = Awaited<ReturnType<typeof build>>  // tipe hasil build

const as = (user: string) => ({ 'x-test-user': user })  // header pengguna uji
const get = (b: Built, user = 'u1') => b.app.inject({ method: 'GET', url: '/api/llm-keys', headers: as(user) })  // GET daftar kunci
/** PUT with the consent the form always sends; a test that is about consent passes `consent` itself. */
const put = (b: Built, provider: string, body: unknown, user = 'u1') =>
  b.app.inject({  // PUT simpan kunci
    method: 'PUT',  // metode PUT
    url: `/api/llm-keys/${provider}`,  // alamat dengan id penyedia
    payload: (body && typeof body === 'object' ? { consent: true, ...(body as object) } : body) as any,  // consent true ditambahkan bila body objek
    headers: as(user),  // pengguna uji
  })
const test_ = (b: Built, provider: string, user = 'u1') =>  // POST uji kunci yang tersimpan
  b.app.inject({ method: 'POST', url: `/api/llm-keys/${provider}/test`, headers: as(user) })  // kirim lewat inject
const del = (b: Built, provider: string, user = 'u1') =>  // DELETE hapus kunci
  b.app.inject({ method: 'DELETE', url: `/api/llm-keys/${provider}`, headers: as(user) })  // kirim lewat inject

/** A stored row as the migration shapes it. */
function storedRow(userId: string, provider: string, key: string, extra: Record<string, any> = {}) {
  return {  // baris tabel seperti hasil simpan sungguhan
    id: `row-${userId}-${provider}`,  // id baris unik per pengguna dan penyedia
    user_id: userId,  // pemilik baris
    provider,  // penyedia
    key_encrypted: encryptByokKey(key, { userId, provider }),  // kunci dienkripsi dengan konteks pengguna dan penyedia
    key_last4: key.slice(-4),  // empat karakter terakhir untuk tampilan
    status: 'valid',  // status awal valid
    last_error: null,  // tanpa galat
    last_validated_at: '2026-11-01T00:00:00.000Z',  // waktu validasi
    model: null,  // tanpa model
    data_consent_at: '2026-11-01T00:00:00.000Z',  // waktu persetujuan data
    created_at: '2026-11-01T00:00:00.000Z',  // waktu dibuat
    updated_at: '2026-11-01T00:00:00.000Z',  // waktu diperbarui
    ...extra,  // timpa dengan nilai tambahan dari tes
  }
}

const rows = (b: Built) => b.db.rows(LLM_KEYS_TABLE)  // pembantu: baris yang ada di tabel saat ini

// ---------------------------------------------------------------- feature flag

// Perilaku: bila flag BYOK mati, GET menjawab enabled false tanpa membaca tabel, PUT dan test ditolak 403, tetapi DELETE tetap jalan.
test('flag off: GET says enabled false, PUT and test answer 403, DELETE still works', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // tabel sudah berisi satu kunci pengguna
  const b = await build({ db: seed, env: {} })  // flag mati: env kosong

  const list = await get(b)  // GET daftar
  assert.equal(list.statusCode, 200)  // tetap 200
  assert.equal(list.json().enabled, false)  // enabled false
  assert.deepEqual(list.json().keys, [], 'flag off: the table is not read and no key is listed')  // tidak ada kunci yang dikembalikan
  assert.equal(b.selects.filter((s) => s.table === LLM_KEYS_TABLE).length, 0, 'flag off: GET does not query the table')  // tabel tidak di-select sama sekali

  const p = await put(b, 'anthropic', { apiKey: KEY2 })  // PUT mencoba menyimpan
  assert.equal(p.statusCode, 403)  // 403
  assert.deepEqual(p.json(), { code: 'byok_disabled' })  // kode byok_disabled

  const t = await test_(b, 'anthropic')  // uji kunci
  assert.equal(t.statusCode, 403)  // 403 juga
  assert.deepEqual(t.json(), { code: 'byok_disabled' })  // kode sama

  assert.equal(b.provider.state.calls.length, 0, 'no provider call while disabled')  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan

  const d = await del(b, 'anthropic')  // DELETE tetap diizinkan
  assert.equal(d.statusCode, 200)  // berhasil
  assert.deepEqual(d.json(), { deleted: true })  // tanda terhapus
  assert.equal(rows(b).length, 0)  // baris hilang dari tabel
  await b.app.close()
})

// Perilaku: flag mati dan tabel hilang atau rusak: GET tetap 200 karena tabel tidak disentuh.
test('GET with the flag off answers 200 { enabled:false, keys:[] } even when the table is missing or broken', async () => {
  for (const [code, message] of [['42P01', 'relation "user_llm_keys" does not exist'], ['PGRST205', 'Could not find the table'], ['XX000', 'boom']]) {  // tiga galat database: tabel tidak ada (Postgres), tabel tidak ada (PostgREST), galat umum
    const broken = new FakeDb()  // database yang dipaksa gagal
    broken.failOn(LLM_KEYS_TABLE, 'select', message, code)  // select ke tabel gagal dengan kode itu
    const b = await build({ db: broken, env: {} })  // flag mati
    const res = await get(b)  // panggil GET
    assert.equal(res.statusCode, 200, code)  // tetap 200
    assert.deepEqual(res.json(), { enabled: false, providers: ALL_PROVIDERS, keys: [] }, code)  // jawaban tetap enabled false
    assert.equal(b.selects.filter((s) => s.table === LLM_KEYS_TABLE).length, 0, `${code}: table not queried`)  // tabel tidak di-query
    await b.app.close()
  }
})

// Perilaku: flag nyala tetapi tabel belum ada (migrasi belum jalan): enabled false, bukan 500; galat lain tetap 500 tanpa detail.
test('GET with the flag on but the table missing (migration not run): 200 { enabled:false, keys:[] }, not 500', async () => {
  for (const code of ['42P01', 'PGRST205']) {  // dua kode tabel tidak ada
    const broken = new FakeDb()  // database rusak
    broken.failOn(LLM_KEYS_TABLE, 'select', 'relation "user_llm_keys" does not exist', code)  // select gagal
    const b = await build({ db: broken })  // flag nyala (bawaan)
    const res = await get(b)  // panggil GET
    assert.equal(res.statusCode, 200, code)  // 200
    assert.deepEqual(res.json(), { enabled: false, providers: ALL_PROVIDERS, keys: [] }, code)  // enabled false
    await b.app.close()
  }
  // Any other database failure with the flag on is still a server error without the database text.
  const broken = new FakeDb()
  broken.failOn(LLM_KEYS_TABLE, 'select', 'secret db detail', 'XX000')  // galat lain (bukan tabel hilang)
  const b = await build({ db: broken })  // bangun aplikasi
  const res = await get(b)  // panggil GET
  assert.equal(res.statusCode, 500)  // tetap 500
  assert.equal(res.body.includes('secret db detail'), false)  // pesan database tidak diteruskan ke klien
  await b.app.close()
})

// Perilaku: hanya teks persis "true" yang menyalakan flag; nilai lain dianggap mati.
test('flag: only the exact text "true" turns it on', async () => {
  for (const v of ['false', '1', 'TRUE', '']) {  // nilai yang harus dianggap mati
    const b = await build({ env: { BYOK_ENABLED: v } })  // aplikasi dengan nilai itu
    assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 403, v)  // PUT ditolak 403
    assert.equal((await get(b)).json().enabled, false, v)  // GET enabled false
    await b.app.close()
  }
  const on = await build({ env: { BYOK_ENABLED: 'true' } })  // hanya "true" menyalakan
  assert.equal((await get(on)).json().enabled, true)  // enabled true
  await on.app.close()
})

// Perilaku: semua rute menjawab 401 unauthorized bila tidak ada pengguna login.
test('401 without a user, on every route', async () => {
  const b = await build()  // tanpa header pengguna
  for (const [method, url] of [  // empat rute dan metodenya
    ['GET', '/api/llm-keys'],  // daftar kunci
    ['PUT', '/api/llm-keys/anthropic'],
    ['POST', '/api/llm-keys/anthropic/test'],
    ['DELETE', '/api/llm-keys/anthropic'],
  ] as const) {
    const res = await b.app.inject({ method, url, payload: method === 'PUT' ? { apiKey: KEY } : undefined })  // panggilan tanpa header pengguna
    assert.equal(res.statusCode, 401, `${method} ${url}`)  // 401
    assert.deepEqual(res.json(), { code: 'unauthorized' })  // kode tetap
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()
})

// ---------------------------------------------------------------- PUT: input checks

// Perilaku: id penyedia tidak dikenal (termasuk nama berbahaya) dijawab 400 unknown_provider tanpa efek.
test('PUT: unknown provider is 400 unknown_provider and nothing is called', async () => {
  const b = await build()  // aplikasi bersih
  for (const p of ['groq', 'Anthropic', '__proto__', 'constructor']) {  // nama di luar daftar, huruf besar, dan kunci prototipe
    const res = await put(b, p, { apiKey: KEY })  // PUT ke nama itu
    assert.equal(res.statusCode, 400, p)  // 400
    assert.deepEqual(res.json(), { code: 'unknown_provider' })  // kode unknown_provider
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()
})

// Perilaku: format kunci salah atau kunci milik penyedia lain ditolak 400 sebelum memanggil penyedia atau menulis.
test('PUT: key_format and wrong_provider, without a provider call or a write', async () => {
  const b = await build()
  const cases: Array<[string, unknown, string]> = [  // tabel kasus: penyedia, body, kode yang diharapkan
    ['anthropic', {}, 'key_format'],  // tanpa apiKey
    ['anthropic', { apiKey: 123 }, 'key_format'],  // bukan string
    ['anthropic', { apiKey: 'short' }, 'key_format'],  // terlalu pendek
    ['anthropic', { apiKey: 'a'.repeat(301) }, 'key_format'],  // terlalu panjang (301 karakter)
    ['anthropic', { apiKey: 'sk-ant-test-' + 'a b '.repeat(10) }, 'key_format'],  // mengandung spasi
    ['anthropic', { apiKey: 'x'.repeat(30) + '$' }, 'key_format'],  // mengandung karakter terlarang
    ['openai', { apiKey: KEY }, 'wrong_provider'],  // bentuk Anthropic dikirim ke OpenAI
    ['gemini', { apiKey: KEY }, 'wrong_provider'],  // bentuk Anthropic dikirim ke Gemini
    ['openrouter', { apiKey: KEY }, 'wrong_provider'],  // bentuk Anthropic dikirim ke OpenRouter
    ['openai', { apiKey: 'sk-or-v1-' + 'a1b2c3d4'.repeat(5) }, 'wrong_provider'],  // bentuk OpenRouter dikirim ke OpenAI
  ]
  for (const [provider, body, code] of cases) {  // tiap kasus
    const res = await put(b, provider, body)  // PUT
    assert.equal(res.statusCode, 400, `${provider} ${code}`)  // 400
    assert.deepEqual(res.json(), { code })  // kode sesuai tabel
  }
  const noBody = await b.app.inject({ method: 'PUT', url: '/api/llm-keys/anthropic', headers: as('u1') })  // PUT tanpa body sama sekali
  assert.equal(noBody.statusCode, 400)  // 400
  assert.deepEqual(noBody.json(), { code: 'consent_required' })  // tanpa persetujuan: consent_required lebih dulu
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()
})

// Perilaku: body melebihi batas ditolak 413 dan JSON rusak ditolak 400 dengan kode tetap, tanpa mengutip isinya.
test('PUT: a body over the limit is refused (413) and a broken JSON body is a fixed 400', async () => {
  const b = await build()  // aplikasi bersih
  const big = await b.app.inject({  // kirim body terlalu besar
    method: 'PUT',
    url: '/api/llm-keys/anthropic',
    headers: { ...as('u1'), 'content-type': 'application/json' },
    payload: JSON.stringify({ apiKey: 'a'.repeat(5000) }),  // apiKey 5000 karakter melampaui batas
  })
  assert.equal(big.statusCode, 413)  // 413
  assert.deepEqual(big.json(), { code: 'invalid_request' })  // kode invalid_request

  const broken = await b.app.inject({  // kirim JSON rusak
    method: 'PUT',
    url: '/api/llm-keys/anthropic',
    headers: { ...as('u1'), 'content-type': 'application/json' },
    payload: `{"apiKey":"${KEY}`,  // string JSON tidak ditutup
  })
  assert.equal(broken.statusCode, 400)  // 400
  assert.deepEqual(broken.json(), { code: 'invalid_request' })  // kode tetap
  assert.equal(JSON.stringify(broken.json()).includes(KEY), false)  // kunci tidak ikut di respons
  assert.equal(b.logs().includes(KEY), false, 'a broken body is not quoted in the log')  // dan tidak dikutip di log
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  await b.app.close()
})

// ---------------------------------------------------------------- PUT: provider answer

// Perilaku: penyedia menjawab 401 atau 403 berarti kunci tidak sah: 400 key_invalid dan tidak disimpan.
test('PUT: an invalid key (401, 403) is 400 key_invalid and is never stored', async () => {
  for (const status of [401, 403]) {  // dua status penolakan
    const b = await build({ provider: makeProvider(status) })  // penyedia palsu menjawab status itu
    const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT kunci
    assert.equal(res.statusCode, 400, String(status))  // 400
    assert.deepEqual(res.json(), { code: 'key_invalid' })  // kode key_invalid
    assert.equal(rows(b).length, 0)  // tabel tetap kosong
    assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
    assert.equal(b.provider.state.calls.length, 1)  // penyedia dipanggil sekali
    await b.app.close()
  }
})

// Perilaku: Gemini menjawab kunci salah dengan 400 (dihitung tidak sah), sedangkan penyedia lain yang menjawab 400 dianggap layanan tidak tersedia.
test('PUT: gemini answers an invalid key with 400, which counts as invalid; other providers keep 400 as unavailable', async () => {
  const g = await build({ provider: makeProvider(400) })  // penyedia menjawab 400
  const gr = await put(g, 'gemini', { apiKey: OPENAI_KEY })  // PUT ke Gemini
  assert.equal(gr.statusCode, 400)  // 400
  assert.deepEqual(gr.json(), { code: 'key_invalid' })  // key_invalid
  await g.app.close()  // tutup

  const o = await build({ provider: makeProvider(400) })  // penyedia menjawab 400
  const or = await put(o, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })  // OpenAI wajib model, jadi model disertakan
  assert.equal(or.statusCode, 503)  // 503
  assert.deepEqual(or.json(), { code: 'validation_unavailable' })  // validation_unavailable
  await o.app.close()  // tutup
})

// Perilaku: gangguan penyedia (429, 500, 502, jaringan putus) dijawab 503 validation_unavailable dan tidak menyimpan.
test('PUT: provider trouble (429, 500, network error) is 503 validation_unavailable and nothing is stored', async () => {
  for (const status of [429, 500, 502, new TypeError('fetch failed')] as Array<number | Error>) {  // tiga status galat dan satu galat jaringan
    const b = await build({ provider: makeProvider(status) })  // penyedia palsu
    const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT
    assert.equal(res.statusCode, 503, String(status))  // 503
    assert.deepEqual(res.json(), { code: 'validation_unavailable' })  // kode validation_unavailable
    assert.equal(rows(b).length, 0)  // tabel kosong
    assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
    await b.app.close()  // tutup
  }
})

// Perilaku: rahasia enkripsi hilang atau terlalu pendek: 500 encryption_unavailable, dan kunci tidak sempat dikirim ke penyedia.
test('PUT: no encryption secret is 500 encryption_unavailable, and the key is never sent to the provider', async () => {
  const b = await build()  // aplikasi bersih
  const keep = process.env.BYOK_ENCRYPTION_KEY  // simpan rahasia asli untuk dipulihkan
  try {  // try/finally agar pulih walau tes gagal
    for (const secret of [undefined, 'short-secret']) {  // hilang, lalu terlalu pendek
      if (secret === undefined) delete process.env.BYOK_ENCRYPTION_KEY  // hapus env
      else process.env.BYOK_ENCRYPTION_KEY = secret  // pasang rahasia pendek
      const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT
      assert.equal(res.statusCode, 500, String(secret))  // 500
      assert.deepEqual(res.json(), { code: 'encryption_unavailable' })  // kode encryption_unavailable
    }
  } finally {  // blok finally
    process.env.BYOK_ENCRYPTION_KEY = keep  // pulihkan rahasia
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(rows(b).length, 0)  // tidak ada yang tersimpan
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- PUT: success

// Perilaku: kunci sah disimpan terenkripsi, bukan plaintext, dan jawaban hanya memuat empat karakter terakhir.
test('PUT: a valid key is stored encrypted (never plaintext) and the reply carries only the last four', async () => {
  const b = await build()  // aplikasi bersih
  const res = await put(b, 'anthropic', { apiKey: `  ${KEY}  ` })  // kunci dengan spasi di kiri dan kanan
  assert.equal(res.statusCode, 200)  // 200
  assert.deepEqual(res.json(), {  // jawaban berisi informasi kunci saja
    key: { provider: 'anthropic', last4: KEY.slice(-4), status: 'valid', lastValidatedAt: '2026-11-23T10:00:00.000Z', model: null },  // empat digit, status, waktu validasi, model
  })

  const stored = rows(b)  // isi tabel
  assert.equal(stored.length, 1)  // satu baris
  const row = stored[0]  // baris itu
  assert.equal(row.user_id, 'u1')  // pemilik
  assert.equal(row.provider, 'anthropic')  // penyedia
  assert.equal(row.key_last4, KEY.slice(-4))  // empat digit terakhir
  assert.equal(row.status, 'valid')  // status valid
  assert.equal(row.last_error, null)  // tanpa galat
  assert.equal(row.last_validated_at, '2026-11-23T10:00:00.000Z')  // waktu validasi dari jam uji
  assert.equal(row.updated_at, '2026-11-23T10:00:00.000Z')  // waktu diperbarui
  assert.equal(row.model, null)  // tanpa model
  assert.equal(row.data_consent_at, '2026-11-23T10:00:00.000Z')  // persetujuan data dicatat
  assert.notEqual(row.key_encrypted, KEY)  // yang tersimpan bukan kunci mentah
  assert.equal(JSON.stringify(row).includes(KEY), false, 'no plaintext anywhere in the row')  // plaintext tidak ada di mana pun
  assert.equal(decryptByokKey(row.key_encrypted, { userId: 'u1', provider: 'anthropic' }), KEY, 'trimmed key round trips')  // dekripsi dengan konteks benar mengembalikan kunci terpangkas
  assert.throws(() => decryptByokKey(row.key_encrypted, { userId: 'u2', provider: 'anthropic' }))  // konteks pengguna lain gagal didekripsi

  const body = res.body  // isi respons
  assert.equal(body.includes(KEY), false)  // tanpa kunci
  assert.equal(body.includes(row.key_encrypted), false)  // tanpa ciphertext
  assert.equal(body.includes('key_encrypted'), false)  // tanpa nama kolom
  await b.app.close()  // tutup
})

// Perilaku: kunci dikirim ke penyedia lewat header, bukan lewat URL, untuk tiap penyedia terverifikasi, dan redirect tidak diikuti.
test('PUT: the key goes to the provider in a header, not in the URL (every verified provider)', async () => {
  const bearer = (url: string) => ({ url, header: 'Authorization', value: `Bearer ${OPENAI_KEY}` })  // pembantu bentuk Bearer
  const expected: Record<string, { url: string; header: string; value: string }> = {  // tabel alamat, header, dan nilai yang diharapkan per penyedia
    anthropic: { url: 'https://api.anthropic.com/v1/models?limit=1', header: 'x-api-key', value: KEY },  // Anthropic memakai x-api-key
    openai: bearer('https://api.openai.com/v1/models'),  // OpenAI: Bearer
    gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', header: 'x-goog-api-key', value: OPENAI_KEY },  // Gemini memakai x-goog-api-key
    openrouter: bearer('https://openrouter.ai/api/v1/key'),  // OpenRouter
    deepseek: bearer('https://api.deepseek.com/models'),  // DeepSeek
    moonshot: bearer('https://api.moonshot.ai/v1/models'),  // Moonshot
    mimo: bearer('https://api.xiaomimimo.com/v1/models'),  // MiMo
    numes: bearer('https://api.numes.ai/api/v1/key'),  // Numes
    crowllm: bearer('https://crowllm.com/v1/models'),  // CrowLLM
  }
  assert.deepEqual(Object.keys(expected), VERIFIED_IDS, 'the table covers every verified provider')  // tabel mencakup semua penyedia terverifikasi
  for (const [provider, want] of Object.entries(expected)) {  // satu aplikasi per penyedia
    const b = await build()  // aplikasi bersih
    const key = provider === 'anthropic' ? KEY : OPENAI_KEY  // Anthropic memakai KEY, lainnya OPENAI_KEY
    // openai and crowllm have no default model, so the form must send one.
    const res = await put(b, provider, { apiKey: key, ...(NEEDS_MODEL.includes(provider) ? { model: 'some-model' } : {}) })
    assert.equal(res.statusCode, 200, provider)  // berhasil
    assert.equal(b.provider.state.calls.length, 1)  // satu panggilan ke penyedia
    const call = b.provider.state.calls[0]  // panggilan itu
    assert.equal(call.url, want.url, provider)  // alamat sesuai tabel
    assert.equal(call.url.includes(key), false, `${provider}: key in URL`)  // kunci tidak ada di URL
    assert.equal(call.headers[want.header], want.value, provider)  // header berisi kunci
    assert.equal(call.redirect, 'manual', provider)  // redirect manual (tidak diikuti)
    assert.equal(res.json().key.provider, provider)  // jawaban memuat nama penyedia
    assert.equal(rows(b)[0].provider, provider)  // baris tersimpan atas penyedia itu
    assert.equal(decryptByokKey(rows(b)[0].key_encrypted, { userId: 'u1', provider: provider as any }), key, provider)  // kunci tersimpan bisa didekripsi kembali
    await b.app.close()  // tutup
  }
})

// Perilaku: kunci kedua untuk penyedia yang sama menggantikan baris (upsert); created_at tetap, updated_at maju, baris tetap satu.
test('PUT: a second key for the same provider replaces the row (upsert), keeping one row', async () => {
  const b = await build()  // aplikasi bersih
  await put(b, 'anthropic', { apiKey: KEY })  // simpan pertama
  const created = rows(b)[0].created_at  // catat waktu dibuat
  b.clock.now = T0 + 60_000  // majukan jam 60 detik
  const res = await put(b, 'anthropic', { apiKey: KEY2 })  // simpan kedua
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(res.json().key.last4, KEY2.slice(-4))  // empat digit kunci baru
  assert.equal(rows(b).length, 1)  // tetap satu baris
  assert.equal(rows(b)[0].created_at, created)  // created_at tidak berubah
  assert.equal(rows(b)[0].updated_at, '2026-11-23T10:01:00.000Z')  // updated_at maju satu menit
  assert.equal(decryptByokKey(rows(b)[0].key_encrypted, { userId: 'u1', provider: 'anthropic' }), KEY2)  // kunci baru yang tersimpan

  // Another provider adds a second row.
  await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })
  assert.equal(rows(b).length, 2)  // penyedia lain menambah baris
  await b.app.close()  // tutup
})

// Perilaku: mengganti kunci dengan kunci tidak sah tidak mengubah kunci lama yang tersimpan.
test('PUT: replacing a stored key with an invalid one leaves the stored key untouched', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // baris lama sudah ada
  const before = JSON.stringify(seed.rows(LLM_KEYS_TABLE))  // salinan isi tabel sebelum
  const b = await build({ db: seed, provider: makeProvider(401) })  // penyedia menolak
  const res = await put(b, 'anthropic', { apiKey: KEY2 })  // PUT kunci baru
  assert.equal(res.statusCode, 400)  // 400
  assert.equal(JSON.stringify(rows(b)), before)  // tabel persis sama
  await b.app.close()  // tutup
})

// Perilaku: validasi ulang yang berhasil menghapus status invalid sebelumnya.
test('PUT: a revalidated key clears an earlier invalid status', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY, { status: 'invalid', last_error: 'key_invalid' })] })  // baris lama berstatus invalid dengan galat
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  const res = await put(b, 'anthropic', { apiKey: KEY2 })  // ganti kunci
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(rows(b)[0].status, 'valid')  // jadi valid
  assert.equal(rows(b)[0].last_error, null)  // galat lama terhapus
  await b.app.close()  // tutup
})

// Perilaku: insert yang kalah balapan (galat 23505, baris sudah ada) diulang sebagai update.
test('PUT: an insert that loses a race (23505) is retried as an update', async () => {
  const db = new FakeDb()  // database kosong
  const real = db.from.bind(db)  // simpan from asli
  let raced = false  // penanda balapan sudah terjadi
  // First insert fails with a unique violation, as if another request inserted the row a moment earlier.
  ;(db as any).from = (table: string) => {
    const q: any = real(table)  // query asli
    const insert = q.insert.bind(q)  // insert asli
    q.insert = (payload: any) => {  // ganti insert
      if (!raced) {  // hanya pada panggilan pertama
        raced = true  // tandai terjadi
        db.rows(table).push({ ...payload, key_encrypted: 'from-the-other-request', id: 'other' })  // permintaan lain menyelip dan membuat baris lebih dulu
        return { then: (ok: any) => Promise.resolve({ data: null, error: { message: 'duplicate', code: '23505' } }).then(ok) }  // insert pertama dijawab galat duplikat
      }
      return insert(payload)  // insert berikutnya normal
    }
    return q  // kembalikan query
  }
  const b = await build({ db })  // aplikasi dengan database itu
  const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT
  assert.equal(res.statusCode, 200)  // berhasil lewat update
  assert.equal(rows(b).length, 1)  // tetap satu baris
  assert.equal(decryptByokKey(rows(b)[0].key_encrypted, { userId: 'u1', provider: 'anthropic' }), KEY)  // isi akhir adalah kunci kita
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- registry: unverified providers

// Perilaku: penyedia belum diverifikasi (zhipu, qwen) ditolak 400 provider_unverified; tidak ada yang dikirim atau disimpan.
test('unverified providers: PUT is 400 provider_unverified, nothing is read, sent or stored', async () => {
  const b = await build()  // aplikasi bersih
  for (const p of UNVERIFIED) {  // tiap penyedia belum terverifikasi
    // Precedence: the provider is refused before the body is looked at, so even a bad body gets the same answer.
    for (const body of [{ apiKey: OPENAI_KEY }, { apiKey: 'x' }, {}, { apiKey: OPENAI_KEY, consent: false }]) {
      const res = await put(b, p, body)  // PUT
      assert.equal(res.statusCode, 400, p)  // 400
      assert.deepEqual(res.json(), { code: 'provider_unverified' })  // kode provider_unverified
    }
  }
  assert.equal(b.provider.state.calls.length, 0, 'no key was sent anywhere')  // kunci tidak dikirim ke mana pun
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  assert.equal(b.logs().includes(OPENAI_KEY), false)  // kunci tidak muncul di log
  await b.app.close()  // tutup
})

// Perilaku: untuk penyedia belum diverifikasi, test menjawab 404, DELETE deleted false, dan GET tetap mencantumkan id-nya.
test('unverified providers: test is 404, DELETE is deleted false, GET still lists them as ids', async () => {
  const b = await build()  // aplikasi bersih
  for (const p of UNVERIFIED) {  // tiap penyedia belum terverifikasi
    assert.equal((await test_(b, p)).statusCode, 404, p)  // test: 404
    assert.deepEqual((await del(b, p)).json(), { deleted: false })  // hapus: tidak ada yang dihapus
  }
  assert.deepEqual((await get(b)).json().providers, ALL_PROVIDERS)  // GET tetap menampilkan daftar id lengkap
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  await b.app.close()  // tutup
})

// Perilaku: id yang tidak dikenal tetap unknown_provider, bukan provider_unverified.
test('unverified providers: unknown ids are still unknown_provider, not provider_unverified', async () => {
  const b = await build()  // aplikasi bersih
  assert.deepEqual((await put(b, 'groq', { apiKey: KEY })).json(), { code: 'unknown_provider' })  // kode unknown_provider
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- consent

// Perilaku: persetujuan data: PUT tanpa consent bernilai true ditolak 400 consent_required tanpa efek.
test('consent: PUT without consent true is 400 consent_required, and nothing happens', async () => {
  const b = await build()  // aplikasi bersih
  const bodies: unknown[] = [  // bentuk consent yang salah
    { apiKey: KEY, consent: false },  // false
    { apiKey: KEY, consent: 'true' },  // string "true" tidak cukup
    { apiKey: KEY, consent: 1 },  // angka 1 tidak cukup
    { apiKey: KEY, consent: null },  // null
    { apiKey: KEY, consent: 'yes' },  // "yes" bukan true
    { apiKey: 'x' }, // consent is asked before the key is looked at
  ]
  for (const body of bodies) {  // tiap body
    const res = await b.app.inject({ method: 'PUT', url: '/api/llm-keys/anthropic', payload: body as any, headers: as('u1') })  // PUT langsung (tanpa pembantu put yang menambah consent)
    assert.equal(res.statusCode, 400, JSON.stringify(body))  // 400
    assert.deepEqual(res.json(), { code: 'consent_required' })  // kode consent_required
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()  // tutup
})

// Perilaku: penolakan karena belum setuju tidak menghabiskan jatah percobaan.
test('consent: a refusal costs no attempt', async () => {
  const b = await build()  // aplikasi bersih
  for (let i = 0; i < 30; i++) await b.app.inject({ method: 'PUT', url: '/api/llm-keys/anthropic', payload: { apiKey: KEY }, headers: as('u1') })  // 30 permintaan tanpa consent
  assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 200)  // masih bisa menyimpan sesudahnya
  await b.app.close()  // tutup
})

// Perilaku: waktu persetujuan disimpan bersama kunci dan diperbarui saat kunci diganti.
test('consent: the time of consent is stored with the key and renewed when the key is replaced', async () => {
  const b = await build()  // aplikasi bersih
  await put(b, 'anthropic', { apiKey: KEY })  // simpan pertama
  assert.equal(rows(b)[0].data_consent_at, '2026-11-23T10:00:00.000Z')  // waktu persetujuan sama dengan jam uji
  b.clock.now = T0 + 3_600_000  // majukan satu jam
  await put(b, 'anthropic', { apiKey: KEY2 })  // ganti kunci
  assert.equal(rows(b).length, 1)  // tetap satu baris
  assert.equal(rows(b)[0].data_consent_at, '2026-11-23T11:00:00.000Z')  // persetujuan diperbarui
  await b.app.close()  // tutup
})

// Perilaku: uji dan hapus tidak butuh persetujuan baru, dan uji tidak mengubah waktu persetujuan.
test('consent: testing and deleting need no new consent, and a test does not change the consent time', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // kunci lama sudah tersimpan
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  assert.equal((await test_(b, 'anthropic')).statusCode, 200)  // uji tanpa consent: 200
  assert.equal(rows(b)[0].data_consent_at, '2026-11-01T00:00:00.000Z')  // waktu persetujuan tidak berubah
  assert.deepEqual((await del(b, 'anthropic')).json(), { deleted: true })  // hapus tanpa consent: berhasil
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- model

// Perilaku: model disimpan terpangkas dan dikembalikan oleh PUT, GET, dan test.
test('model: stored, trimmed and returned by PUT, GET and test', async () => {
  const b = await build()  // aplikasi bersih
  const res = await put(b, 'openrouter', { apiKey: OPENAI_KEY, model: '  qwen/qwen3-32b:free ' })  // model dengan spasi di sekitarnya
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(res.json().key.model, 'qwen/qwen3-32b:free')  // jawaban memuat model terpangkas
  assert.equal(rows(b)[0].model, 'qwen/qwen3-32b:free')  // tersimpan terpangkas

  const list = await get(b)  // GET daftar
  assert.equal(list.json().keys[0].model, 'qwen/qwen3-32b:free')  // model ikut di daftar

  const tested = await test_(b, 'openrouter')  // uji kunci
  assert.equal(tested.statusCode, 200)  // 200
  assert.equal(tested.json().key.model, 'qwen/qwen3-32b:free')  // model ikut di hasil uji
  await b.app.close()  // tutup
})

// Perilaku: model tidak ada, null, atau kosong berarti tanpa model; kunci pengganti tanpa model menghapus model lama.
test('model: absent, null and blank mean none; a replacement without a model clears the old one', async () => {
  const b = await build()  // aplikasi bersih
  for (const body of [{ apiKey: KEY }, { apiKey: KEY, model: null }, { apiKey: KEY, model: '' }, { apiKey: KEY, model: '   ' }]) {  // empat bentuk tanpa model
    const res = await put(b, 'anthropic', body)  // PUT
    assert.equal(res.statusCode, 200, JSON.stringify(body))  // 200
    assert.equal(res.json().key.model, null)  // model null di jawaban
    assert.equal(rows(b)[0].model, null)  // model null di tabel
  }
  await put(b, 'anthropic', { apiKey: KEY, model: 'claude-sonnet-4-5' })  // simpan dengan model
  assert.equal(rows(b)[0].model, 'claude-sonnet-4-5')  // model tersimpan
  await put(b, 'anthropic', { apiKey: KEY2 })  // ganti kunci tanpa model
  assert.equal(rows(b)[0].model, null)  // model dikosongkan
  await b.app.close()  // tutup
})

// Perilaku: nama model berbentuk salah ditolak 400 model_format dan kunci tidak dikirim ke penyedia.
test('model: a bad name is 400 model_format and the key is not sent to the provider', async () => {
  const b = await build()  // aplikasi bersih
  const bad: unknown[] = ['gpt 4', 'a'.repeat(101), 'model;rm', 'modèle', 'a\nb', '<script>', 123, true, ['gpt-4o'], { id: 'x' }]  // berspasi, terlalu panjang, karakter berbahaya, huruf beraksen, baris baru, tag, dan bukan string
  for (const model of bad) {  // tiap model buruk
    const res = await put(b, 'openai', { apiKey: OPENAI_KEY, model })  // PUT ke OpenAI
    assert.equal(res.statusCode, 400, JSON.stringify(model))  // 400
    assert.deepEqual(res.json(), { code: 'model_format' })  // kode model_format
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  // Limits: 100 characters pass.
  assert.equal((await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'a'.repeat(100) })).statusCode, 200)
  await b.app.close()
})

// ---------------------------------------------------------------- model_required

// Perilaku: OpenAI dan CrowLLM wajib model; tanpa model 400 model_required tanpa menyimpan, mengirim, atau menghitung percobaan.
test('model_required: openai and crowllm without a model are 400, nothing is stored, sent or counted', async () => {
  const b = await build()  // aplikasi bersih
  const noModel: object[] = [  // bentuk tanpa model
    { apiKey: OPENAI_KEY },  // tanpa field model
    { apiKey: OPENAI_KEY, model: null },  // model null
    { apiKey: OPENAI_KEY, model: '' },  // model kosong
    { apiKey: OPENAI_KEY, model: '   ' },  // model spasi saja
  ]
  for (const provider of NEEDS_MODEL) {  // tiap penyedia wajib model
    for (const body of noModel) {  // tiap body tanpa model
      const res = await put(b, provider, body)  // PUT
      assert.equal(res.statusCode, 400, `${provider} ${JSON.stringify(body)}`)  // 400
      assert.deepEqual(res.json(), { code: 'model_required' })  // kode model_required
    }
  }
  assert.equal(b.provider.state.calls.length, 0, 'the key was not sent to the provider')  // kunci tidak dikirim ke penyedia
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  assert.equal(rows(b).length, 0)  // tabel kosong
  assert.equal(b.logs().includes(OPENAI_KEY), false)  // kunci tidak muncul di log

  // No attempt was used: far more refusals than the limit of 10, and the user can still save.
  for (let i = 0; i < 30; i++) await put(b, 'openai', { apiKey: OPENAI_KEY })
  assert.equal((await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })).statusCode, 200)  // dengan model, berhasil
  await b.app.close()  // tutup
})

// Perilaku: pembatas yang hanya mengizinkan satu percobaan tidak tersentuh oleh penolakan model_required.
test('model_required: an injected limiter with one attempt is still untouched by refusals', async () => {
  const limiter = createAttemptLimiter({ max: 1, now: () => T0 })  // pembatas satu percobaan dengan jam tetap
  const b = await build({ limiter })  // aplikasi dengan pembatas itu
  assert.equal((await put(b, 'crowllm', { apiKey: OPENAI_KEY })).statusCode, 400)  // CrowLLM tanpa model: ditolak, tidak dihitung
  assert.equal((await put(b, 'openai', { apiKey: OPENAI_KEY })).statusCode, 400)  // OpenAI tanpa model: ditolak, tidak dihitung
  assert.equal((await put(b, 'crowllm', { apiKey: OPENAI_KEY, model: 'some-model' })).statusCode, 200)  // percobaan sah pertama lolos
  assert.equal((await put(b, 'crowllm', { apiKey: OPENAI_KEY, model: 'some-model' })).statusCode, 429)  // percobaan kedua kena 429
  await b.app.close()  // tutup
})

// Perilaku: dengan model, OpenAI dan CrowLLM tersimpan dan modelnya dikembalikan.
test('model_required: with a model openai and crowllm are saved and the model is returned', async () => {
  const b = await build()  // aplikasi bersih
  const o = await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })  // OpenAI dengan model
  assert.equal(o.statusCode, 200)  // 200
  assert.equal(o.json().key.model, 'gpt-4o')  // model dikembalikan
  const c = await put(b, 'crowllm', { apiKey: OPENAI_KEY, model: ' some-model ' })  // CrowLLM dengan model berspasi
  assert.equal(c.statusCode, 200)  // 200
  assert.equal(c.json().key.model, 'some-model')  // model terpangkas
  assert.deepEqual(rows(b).map((r) => [r.provider, r.model]), [['openai', 'gpt-4o'], ['crowllm', 'some-model']])  // tabel memuat pasangan penyedia dan model
  await b.app.close()  // tutup
})

// Perilaku: mengganti kunci wajib menyertakan model lagi; penolakan tidak mengubah baris lama.
test('model_required: replacing a key needs the model again, and a refusal leaves the stored row untouched', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'openai', OPENAI_KEY, { model: 'gpt-4o' })] })  // baris lama memuat model
  const before = JSON.stringify(seed.rows(LLM_KEYS_TABLE))  // salinan isi tabel sebelum
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  const res = await put(b, 'openai', { apiKey: OPENAI_KEY + 'x' })  // ganti kunci tanpa model
  assert.equal(res.statusCode, 400)  // 400
  assert.deepEqual(res.json(), { code: 'model_required' })  // kode model_required
  assert.equal(JSON.stringify(rows(b)), before)  // baris tidak berubah
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  await b.app.close()  // tutup
})

// Perilaku: model berbentuk salah ditolak model_format lebih dulu, dan penyedia lain tidak butuh model.
test('model_required: a malformed model is model_format first, and the other providers need no model', async () => {
  const b = await build()  // aplikasi bersih
  const bad = await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt 4o' })  // model berspasi
  assert.deepEqual(bad.json(), { code: 'model_format' })  // kode model_format
  for (const provider of VERIFIED_IDS.filter((id) => !NEEDS_MODEL.includes(id))) {  // penyedia terverifikasi selain yang wajib model
    const res = await put(b, provider, { apiKey: provider === 'anthropic' ? KEY : OPENAI_KEY })  // simpan tanpa model
    assert.equal(res.statusCode, 200, provider)  // berhasil
    assert.equal(res.json().key.model, null, provider)  // model null
  }
  await b.app.close()  // tutup
})

// Perilaku: kewajiban model tidak berlaku untuk test, GET, atau DELETE kunci yang sudah tersimpan.
test('model_required: it does not apply to test, GET or DELETE of a stored key', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'openai', OPENAI_KEY), storedRow('u1', 'crowllm', OPENAI_KEY)] })  // dua kunci lama tanpa model
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  assert.equal((await test_(b, 'openai')).statusCode, 200)  // uji OpenAI: 200
  assert.equal((await test_(b, 'crowllm')).statusCode, 200)  // uji CrowLLM: 200
  assert.equal((await get(b)).json().keys.length, 2)  // GET: dua kunci
  assert.deepEqual((await del(b, 'crowllm')).json(), { deleted: true })  // hapus CrowLLM: berhasil
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- newly verified providers

// Perilaku: penyedia pihak ketiga memakai aturan persetujuan, format, dan wrong_provider yang sama.
test('third-party providers: consent, format and wrong_provider apply as for the others', async () => {
  const b = await build()  // aplikasi bersih
  for (const provider of ['deepseek', 'moonshot', 'mimo', 'numes', 'crowllm']) {  // lima penyedia pihak ketiga
    const noConsent = await b.app.inject({ method: 'PUT', url: `/api/llm-keys/${provider}`, payload: { apiKey: OPENAI_KEY, model: 'm1' }, headers: as('u1') })  // tanpa consent
    assert.deepEqual(noConsent.json(), { code: 'consent_required' }, provider)  // consent_required
    assert.deepEqual((await put(b, provider, { apiKey: 'short', model: 'm1' })).json(), { code: 'key_format' }, provider)  // kunci pendek: key_format
    assert.deepEqual((await put(b, provider, { apiKey: KEY, model: 'm1' })).json(), { code: 'wrong_provider' }, provider)  // kunci Anthropic ke penyedia lain: wrong_provider
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()  // tutup
})

// Perilaku: kunci ditolak (401) tidak disimpan, dan penyedia mati (503) dijawab 503.
test('third-party providers: a refused key (401) is never stored, an unavailable provider is 503', async () => {
  for (const provider of ['deepseek', 'moonshot', 'mimo', 'numes', 'crowllm']) {  // tiap penyedia pihak ketiga
    const body = { apiKey: OPENAI_KEY, model: 'm1' }  // body sah dengan model
    const refused = await build({ provider: makeProvider(401) })  // penyedia menolak kunci
    const r = await put(refused, provider, body)  // PUT
    assert.deepEqual(r.json(), { code: 'key_invalid' }, provider)  // key_invalid
    assert.equal(rows(refused).length, 0)  // tidak tersimpan
    await refused.app.close()  // tutup

    const down = await build({ provider: makeProvider(503) })  // penyedia mati
    const d = await put(down, provider, body)  // PUT
    assert.equal(d.statusCode, 503, provider)  // 503
    assert.deepEqual(d.json(), { code: 'validation_unavailable' })  // validation_unavailable
    assert.equal(rows(down).length, 0)  // tidak tersimpan
    await down.app.close()  // tutup
  }
})

// ---------------------------------------------------------------- redirects

// Perilaku: redirect tidak diikuti; jawaban 3xx dianggap 503 validation_unavailable dan tidak ada yang disimpan.
test('validation: redirects are not followed, a 3xx answer is 503 validation_unavailable and nothing is stored', async () => {
  for (const status of [301, 302, 307, 308]) {  // empat status redirect
    const b = await build({ provider: makeProvider(status) })  // penyedia menjawab redirect
    const res = await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })  // PUT ke OpenAI
    assert.equal(res.statusCode, 503, String(status))  // 503
    assert.deepEqual(res.json(), { code: 'validation_unavailable' })  // validation_unavailable
    assert.equal(rows(b).length, 0)  // tidak tersimpan
    assert.equal(b.provider.state.calls.length, 1)  // satu panggilan saja
    assert.equal(b.provider.state.calls[0].redirect, 'manual')  // mode redirect manual
    await b.app.close()  // tutup
  }
})

// ---------------------------------------------------------------- GET

// Perilaku: GET mengembalikan kunci milik pengguna sendiri dengan field kontrak saja, tanpa key_encrypted atau kunci.
test('GET: lists the user own keys with the contract fields, never key_encrypted or the key', async () => {
  const seed = new FakeDb({  // tabel awal
    [LLM_KEYS_TABLE]: [  // tiga baris
      storedRow('u1', 'openai', OPENAI_KEY, { updated_at: '2026-11-10T00:00:00.000Z', model: 'gpt-4o' }),  // OpenAI dengan model, dan waktu update berbeda
      storedRow('u1', 'anthropic', KEY, { status: 'invalid', last_validated_at: null }),  // Anthropic berstatus invalid
      storedRow('u2', 'gemini', OPENAI_KEY),  // milik pengguna lain
    ],
  })
  const b = await build({ db: seed })  // aplikasi dengan data itu
  const res = await get(b)  // GET sebagai u1
  assert.equal(res.statusCode, 200)  // 200
  assert.deepEqual(res.json(), {  // isi respons persis sesuai kontrak
    enabled: true,  // flag nyala
    providers: ALL_PROVIDERS,  // daftar penyedia lengkap
    keys: [  // hanya kunci u1
      { provider: 'anthropic', last4: KEY.slice(-4), status: 'invalid', lastValidatedAt: null, updatedAt: '2026-11-01T00:00:00.000Z', model: null },  // Anthropic lebih dulu (urut penyedia)
      { provider: 'openai', last4: OPENAI_KEY.slice(-4), status: 'valid', lastValidatedAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z', model: 'gpt-4o' },  // OpenAI sesudahnya
    ],
  })
  const text = res.body  // teks respons
  assert.equal(text.includes('key_encrypted'), false)  // tanpa nama kolom terenkripsi
  assert.equal(text.includes(KEY), false)  // tanpa kunci Anthropic
  assert.equal(text.includes(OPENAI_KEY), false)  // tanpa kunci OpenAI
  for (const r of seed.rows(LLM_KEYS_TABLE)) assert.equal(text.includes(r.key_encrypted), false)  // ciphertext tidak ikut
  assert.equal(text.includes('u2'), false)  // data pengguna lain tidak ikut
  assert.equal(text.includes('user_id'), false)  // kolom user_id tidak ikut

  const selected = b.selects.filter((s) => s.table === LLM_KEYS_TABLE)  // select ke tabel kunci
  assert.ok(selected.length > 0)  // minimal satu select
  for (const s of selected) assert.equal(String(s.cols).includes('key_encrypted'), false, `select(${s.cols})`)  // tidak ada select yang memuat key_encrypted
  await b.app.close()  // tutup
})

// Perilaku: daftar kosong bila pengguna belum punya kunci.
test('GET: empty list when the user has no keys', async () => {
  const b = await build()  // aplikasi bersih
  const res = await get(b)  // GET
  assert.deepEqual(res.json(), { enabled: true, providers: ALL_PROVIDERS, keys: [] })  // enabled true dan keys kosong
  await b.app.close()  // tutup
})

// Perilaku: PUT dan DELETE tidak pernah menyeleksi kolom key_encrypted.
test('PUT and DELETE never select key_encrypted', async () => {
  const b = await build()  // aplikasi bersih
  await put(b, 'anthropic', { apiKey: KEY })  // simpan
  await put(b, 'anthropic', { apiKey: KEY2 })  // ganti
  await get(b)  // daftar
  await del(b, 'anthropic')  // hapus
  for (const s of b.selects) assert.equal(String(s.cols).includes('key_encrypted'), false, `select(${s.cols})`)  // tidak ada select yang memuat key_encrypted
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- POST /test

// Perilaku: test menjawab 404 not_found bila pengguna belum punya kunci untuk penyedia itu atau penyedianya tidak dikenal.
test('test: 404 not_found when the user has no key for that provider or the provider is unknown', async () => {
  const b = await build()  // aplikasi bersih
  for (const p of ['anthropic', 'groq', '__proto__']) {  // penyedia sah tanpa kunci, tidak dikenal, dan nama prototipe
    const res = await test_(b, p)  // uji
    assert.equal(res.statusCode, 404, p)  // 404
    assert.deepEqual(res.json(), { code: 'not_found' })  // kode not_found
  }
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  await b.app.close()  // tutup
})

// Perilaku: kunci yang masih bekerja jadi valid, kunci tersimpan yang dicek, dan jawabannya hanya info kunci.
test('test: a working key stays valid, the stored key is checked, and the reply is key info only', async () => {
  const seed = new FakeDb({  // tabel awal
    [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY, { status: 'invalid', last_error: 'key_invalid', last_validated_at: null })],  // baris invalid tanpa waktu validasi
  })
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  const res = await test_(b, 'anthropic')  // uji
  assert.equal(res.statusCode, 200)  // 200
  assert.deepEqual(res.json(), {  // jawaban hasil uji
    result: 'valid',  // hasil valid
    key: { provider: 'anthropic', last4: KEY.slice(-4), status: 'valid', lastValidatedAt: '2026-11-23T10:00:00.000Z', model: null },  // info kunci dengan waktu validasi baru
  })
  assert.equal(b.provider.state.calls.length, 1)  // satu panggilan ke penyedia
  assert.equal(b.provider.state.calls[0].headers['x-api-key'], KEY, 'the decrypted stored key was used')  // yang dipakai adalah kunci tersimpan yang didekripsi
  assert.equal(rows(b)[0].status, 'valid')  // status jadi valid
  assert.equal(rows(b)[0].last_error, null)  // galat lama terhapus
  assert.equal(rows(b)[0].last_validated_at, '2026-11-23T10:00:00.000Z')  // waktu validasi diperbarui
  assert.equal(rows(b)[0].updated_at, '2026-11-23T10:00:00.000Z')  // waktu update diperbarui
  assert.equal(res.body.includes('key_encrypted'), false)  // tanpa nama kolom terenkripsi
  assert.equal(res.body.includes(KEY), false)  // tanpa kunci
  assert.equal(res.body.includes(rows(b)[0].key_encrypted), false)  // tanpa ciphertext
  await b.app.close()  // tutup
})

// Perilaku: kunci yang kini ditolak penyedia ditandai invalid dengan kode galat singkat.
test('test: a key the provider now refuses is marked invalid with a short error code', async () => {
  for (const status of [401, 403]) {  // dua status penolakan
    const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'openai', OPENAI_KEY)] })  // baris tersimpan sah
    const b = await build({ db: seed, provider: makeProvider(status) })  // penyedia menolak
    const res = await test_(b, 'openai')  // uji
    assert.equal(res.statusCode, 200, String(status))  // tetap 200 (hasil uji, bukan galat)
    assert.equal(res.json().result, 'invalid')  // hasilnya invalid
    assert.equal(res.json().key.status, 'invalid')  // status kunci invalid
    assert.equal(res.json().key.lastValidatedAt, '2026-11-23T10:00:00.000Z')  // waktu validasi diperbarui
    assert.equal(rows(b)[0].status, 'invalid')  // tabel ikut invalid
    assert.equal(rows(b)[0].last_error, 'key_invalid')  // kode galat singkat
    assert.ok(rows(b)[0].last_error.length <= 40)  // panjang galat paling banyak 40
    assert.equal(rows(b)[0].last_validated_at, '2026-11-23T10:00:00.000Z')  // waktu validasi tercatat
    // The key itself is kept: the user can fix the problem at the provider and test again.
    assert.equal(decryptByokKey(rows(b)[0].key_encrypted, { userId: 'u1', provider: 'openai' }), OPENAI_KEY)
    await b.app.close()  // tutup
  }
})

// Perilaku: kunci yang diganti saat pengecekan berjalan tidak ditimpa hasil pengecekan lama.
test('test: a key replaced while the check runs is not overwritten by the old result', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'openai', OPENAI_KEY)] })  // baris awal
  // The provider refuses the OLD key, but before it answers the user stores a new key (new ciphertext).
  const provider = makeProvider(401)
  const inner = provider.fetchImpl  // fetch asli penyedia palsu
  provider.fetchImpl = (async (url: any, init: any) => {  // bungkus: di tengah panggilan, kunci diganti (simulasi balapan)
    seed.rows(LLM_KEYS_TABLE)[0].key_encrypted = 'bmV3LWNpcGhlcnRleHQ='  // ciphertext baru
    seed.rows(LLM_KEYS_TABLE)[0].status = 'valid'  // status valid
    return inner(url, init)  // lanjutkan dengan jawaban penyedia
  }) as typeof fetch  // dipaksa bertipe fetch
  const b = await build({ db: seed, provider })  // aplikasi dengan penyedia pembungkus
  const res = await test_(b, 'openai')  // uji
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(res.json().result, 'invalid')  // hasil pengecekan tetap dilaporkan invalid
  assert.equal(rows(b)[0].key_encrypted, 'bmV3LWNpcGhlcnRleHQ=')  // baris baru tidak ditimpa
  assert.equal(rows(b)[0].status, 'valid')  // status valid tetap
  await b.app.close()  // tutup
})

// Perilaku: gangguan penyedia dijawab unavailable dan tidak mengubah baris.
test('test: provider trouble answers unavailable and changes nothing in the row', async () => {
  for (const status of [429, 500, new Error('network down')] as Array<number | Error>) {  // tiga gangguan
    const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // baris sah
    const before = JSON.stringify(seed.rows(LLM_KEYS_TABLE))  // salinan sebelum
    const b = await build({ db: seed, provider: makeProvider(status) })  // penyedia bermasalah
    const res = await test_(b, 'anthropic')  // uji
    assert.equal(res.statusCode, 200, String(status))  // tetap 200
    assert.equal(res.json().result, 'unavailable')  // hasil unavailable
    assert.equal(res.json().key.status, 'valid', 'the stored status is reported as it was')  // status tersimpan dilaporkan apa adanya
    assert.equal(res.json().key.lastValidatedAt, '2026-11-01T00:00:00.000Z')  // waktu validasi lama
    assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
    assert.equal(JSON.stringify(rows(b)), before)  // tabel tidak berubah
    await b.app.close()  // tutup
  }
})

// Perilaku: kunci tersimpan yang tidak bisa didekripsi dijawab 500 encryption_unavailable dan tidak dikirim ke mana pun.
test('test: a stored key that cannot be decrypted is 500 encryption_unavailable and is not sent anywhere', async () => {
  const row = storedRow('u1', 'anthropic', KEY)  // baris sah
  row.key_encrypted = encryptByokKey(KEY, { userId: 'someone-else', provider: 'anthropic' }) // wrong AAD
  const b = await build({ db: new FakeDb({ [LLM_KEYS_TABLE]: [row] }) })  // aplikasi dengan baris itu
  const res = await test_(b, 'anthropic')  // uji
  assert.equal(res.statusCode, 500)  // 500
  assert.deepEqual(res.json(), { code: 'encryption_unavailable' })  // kode encryption_unavailable
  assert.equal(b.provider.state.calls.length, 0)  // penyedia tidak dipanggil
  assert.equal(b.db.writes.length, 0)  // tidak ada penulisan
  await b.app.close()  // tutup
})

// Perilaku: test memilih key_encrypted (harus mendekripsi) tetapi tidak pernah mengembalikannya.
test('test: it selects key_encrypted (it must decrypt) and still never returns it', async () => {
  const b = await build({ db: new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] }) })  // baris sah
  const res = await test_(b, 'anthropic')  // uji
  assert.equal(res.statusCode, 200)  // 200
  assert.equal(b.selects.filter((s) => String(s.cols).includes('key_encrypted')).length, 1)  // tepat satu select memuat key_encrypted
  assert.equal(res.body.includes('key_encrypted'), false)  // dan tidak ada di respons
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- DELETE

// Perilaku: DELETE menghapus baris dan menjawab deleted true; panggilan kedua menjawab deleted false.
test('DELETE: removes the row and answers deleted true; a second call answers deleted false', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY), storedRow('u1', 'openai', OPENAI_KEY)] })  // dua kunci tersimpan
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  const first = await del(b, 'anthropic')  // hapus Anthropic
  assert.equal(first.statusCode, 200)  // 200
  assert.deepEqual(first.json(), { deleted: true })  // deleted true
  assert.deepEqual(rows(b).map((r) => r.provider), ['openai'])  // tinggal OpenAI
  const second = await del(b, 'anthropic')  // hapus lagi
  assert.deepEqual(second.json(), { deleted: false })  // deleted false
  assert.deepEqual((await del(b, 'groq')).json(), { deleted: false })  // penyedia tidak dikenal juga deleted false
  assert.deepEqual(rows(b).map((r) => r.provider), ['openai'])  // tabel tidak berubah
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- user isolation

// Perilaku: isolasi: pengguna B tidak bisa melihat, menguji, mengganti, atau menghapus kunci pengguna A.
test('isolation: user B cannot list, test, replace or delete user A key', async () => {
  const rowA = storedRow('uA', 'anthropic', KEY)  // baris milik A
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [rowA] })  // tabel awal
  const b = await build({ db: seed })  // aplikasi dengan data itu

  const list = await get(b, 'uB')  // B melihat daftar
  assert.deepEqual(list.json().keys, [])  // kosong
  assert.equal(list.body.includes(KEY.slice(-4)), false)  // empat digit A tidak bocor

  const tested = await test_(b, 'anthropic', 'uB')  // B menguji kunci A
  assert.equal(tested.statusCode, 404)  // 404
  assert.equal(b.provider.state.calls.length, 0, 'B cannot make the server use A key')  // server tidak dipakai untuk memanggil penyedia dengan kunci A

  const deleted = await del(b, 'anthropic', 'uB')  // B menghapus
  assert.deepEqual(deleted.json(), { deleted: false })  // tidak ada yang terhapus
  assert.equal(rows(b).length, 1)  // baris A masih ada
  assert.equal(rows(b)[0].user_id, 'uA')  // masih milik A
  assert.equal(rows(b)[0].key_encrypted, rowA.key_encrypted)  // ciphertext tidak berubah

  // B stores their own key for the same provider: a separate row, A row untouched.
  const put2 = await put(b, 'anthropic', { apiKey: KEY2 }, 'uB')
  assert.equal(put2.statusCode, 200)  // B menyimpan kuncinya sendiri: berhasil
  assert.equal(rows(b).length, 2)  // sekarang dua baris
  const a = rows(b).find((r) => r.user_id === 'uA')!  // baris A
  assert.equal(a.key_encrypted, rowA.key_encrypted)  // baris A tidak berubah
  assert.equal(a.key_last4, KEY.slice(-4))  // empat digit A tetap
  assert.equal(decryptByokKey(rows(b).find((r) => r.user_id === 'uB')!.key_encrypted, { userId: 'uB', provider: 'anthropic' }), KEY2)  // baris B memuat KEY2 terenkripsi untuk B

  // A still sees only their own, and can delete it without touching B.
  assert.equal((await get(b, 'uA')).json().keys.length, 1)
  assert.deepEqual((await del(b, 'anthropic', 'uA')).json(), { deleted: true })  // A menghapus kuncinya
  assert.deepEqual(rows(b).map((r) => r.user_id), ['uB'])  // tinggal baris B
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- attempt limit

// Perilaku: percobaan ke-11 (PUT atau test) dalam satu jam ditolak 429 dengan header Retry-After.
test('limit: the 11th PUT or test within an hour is 429 with Retry-After', async () => {
  const b = await build({ provider: makeProvider(401) }) // every PUT reaches the provider and fails: still counts
  for (let i = 0; i < 10; i++) {  // sepuluh percobaan yang diizinkan
    const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT
    assert.equal(res.statusCode, 400, `attempt ${i + 1}`)  // penyedia menolak (400), tetapi percobaan tetap dihitung
  }
  const blocked = await put(b, 'anthropic', { apiKey: KEY })  // percobaan kesebelas
  assert.equal(blocked.statusCode, 429)  // 429
  assert.deepEqual(blocked.json(), { code: 'too_many_attempts' })  // kode too_many_attempts
  assert.equal(blocked.headers['retry-after'], '3600')  // tunggu 3600 detik
  assert.equal(b.provider.state.calls.length, 10, 'the blocked attempt never reached the provider')  // percobaan yang diblokir tidak sampai ke penyedia

  b.clock.now = T0 + 1_800_000  // majukan 30 menit
  const still = await put(b, 'anthropic', { apiKey: KEY })  // masih diblokir
  assert.equal(still.statusCode, 429)  // 429
  assert.equal(still.headers['retry-after'], '1800')  // sisa tunggu 1800 detik

  // Another user is not affected.
  assert.equal((await put(b, 'anthropic', { apiKey: KEY }, 'u2')).statusCode, 400)

  // After the hour the user can try again.
  b.clock.now = T0 + 3_600_001
  assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 400)  // sesudah satu jam penuh boleh lagi
  await b.app.close()  // tutup
})

// Perilaku: test berbagi jatah percobaan dengan PUT.
test('limit: test calls share the budget with PUT', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // baris sah
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  for (let i = 0; i < 5; i++) assert.equal((await test_(b, 'anthropic')).statusCode, 200)  // lima test
  for (let i = 0; i < 5; i++) assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 200)  // lima PUT sah
  const blockedTest = await test_(b, 'anthropic')  // percobaan kesebelas berupa test
  assert.equal(blockedTest.statusCode, 429)  // 429
  assert.deepEqual(blockedTest.json(), { code: 'too_many_attempts' })  // kode too_many_attempts
  assert.ok(Number(blockedTest.headers['retry-after']) > 0)  // Retry-After lebih dari 0
  assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 429)  // PUT juga 429
  await b.app.close()  // tutup
})

// Perilaku: input yang ditolak tidak memakai jatah (format salah, 404, flag mati, GET, DELETE).
test('limit: refused input costs no attempt (format errors, 404, disabled flag, GET, DELETE)', async () => {
  const b = await build()  // aplikasi bersih
  for (let i = 0; i < 30; i++) {  // 30 putaran
    await put(b, 'anthropic', { apiKey: 'short' })  // format salah
    await put(b, 'groq', { apiKey: KEY })  // penyedia tidak dikenal
    await test_(b, 'anthropic') // 404, no key stored
    await get(b)  // GET tidak dihitung
    await del(b, 'anthropic')  // DELETE tidak dihitung
  }
  const res = await put(b, 'anthropic', { apiKey: KEY })  // tetap bisa menyimpan
  assert.equal(res.statusCode, 200)  // 200
  await b.app.close()  // tutup
})

// Perilaku: pembatas suntikan dipakai oleh rute.
test('limit: an injected limiter is used', async () => {
  const limiter = createAttemptLimiter({ max: 1, now: () => T0 })  // pembatas satu percobaan
  const b = await build({ limiter })  // aplikasi dengan pembatas itu
  assert.equal((await put(b, 'anthropic', { apiKey: KEY })).statusCode, 200)  // percobaan pertama lolos
  assert.equal((await put(b, 'openai', { apiKey: OPENAI_KEY, model: 'gpt-4o' })).statusCode, 429)  // percobaan kedua kena 429
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- empty bodies and errors

// Perilaku: POST test dan DELETE menerima body kosong walau content-type application/json.
test('POST test and DELETE accept an empty body under content-type application/json', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // baris sah
  const b = await build({ db: seed })  // aplikasi dengan baris itu
  const headers = { ...as('u1'), 'content-type': 'application/json' }  // header JSON tanpa isi
  const t = await b.app.inject({ method: 'POST', url: '/api/llm-keys/anthropic/test', headers, payload: '' })  // POST test
  assert.equal(t.statusCode, 200)  // 200
  const d = await b.app.inject({ method: 'DELETE', url: '/api/llm-keys/anthropic', headers, payload: '' })  // DELETE
  assert.equal(d.statusCode, 200)  // 200
  assert.deepEqual(d.json(), { deleted: true })  // terhapus
  await b.app.close()  // tutup
})

// Perilaku: galat database dijawab 500 internal_error, dan pesannya (yang bisa mengutip isi baris) tidak dicatat atau dikembalikan.
test('database errors are 500 internal_error, and their message (which may quote row data) is not logged or returned', async () => {
  const leak = `Failing row contains (${KEY}, secret-ciphertext)`  // pesan galat yang memuat kunci dan ciphertext
  for (const op of ['select', 'update', 'delete'] as const) {  // tiga operasi
    const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'anthropic', KEY)] })  // baris sah
    seed.failOn(LLM_KEYS_TABLE, op, leak, '23503')  // operasi itu dipaksa gagal
    const b = await build({ db: seed })  // aplikasi dengan database itu
    const res =  // pilih rute sesuai operasi
      op === 'select' ? await get(b) : op === 'update' ? await put(b, 'anthropic', { apiKey: KEY2 }) : await del(b, 'anthropic')  // select lewat GET, update lewat PUT, delete lewat DELETE
    assert.equal(res.statusCode, 500, op)  // 500
    assert.deepEqual(res.json(), { code: 'internal_error' })  // kode internal_error
    assert.equal(res.body.includes('secret-ciphertext'), false)  // tanpa ciphertext di respons
    assert.equal(res.body.includes(KEY), false)  // tanpa kunci di respons
    const logs = b.logs()  // isi log
    assert.ok(logs.length > 0)  // logger aktif
    assert.equal(logs.includes('secret-ciphertext'), false, op)  // tanpa ciphertext di log
    assert.equal(logs.includes(KEY), false, op)  // tanpa kunci di log
    assert.match(logs, /23503/)  // kode galat boleh dicatat
    await b.app.close()  // tutup
  }

  const insertFails = new FakeDb()  // insert gagal pada kunci baru
  insertFails.failOn(LLM_KEYS_TABLE, 'insert', leak, '23503')  // insert dipaksa gagal
  const b = await build({ db: insertFails })  // aplikasi dengan database itu
  const res = await put(b, 'anthropic', { apiKey: KEY })  // PUT
  assert.equal(res.statusCode, 500)  // 500
  assert.deepEqual(res.json(), { code: 'internal_error' })  // kode internal_error
  assert.equal(b.logs().includes('secret-ciphertext'), false)  // tanpa ciphertext di log
  await b.app.close()  // tutup
})

// ---------------------------------------------------------------- logs

// Perilaku: di semua rute dan hasil, kunci, body, ciphertext, dan teks penyedia tidak pernah muncul di log atau respons.
test('logs: across every route and outcome the key, the body, the ciphertext and provider text never appear', async () => {
  const seed = new FakeDb({ [LLM_KEYS_TABLE]: [storedRow('u1', 'openai', OPENAI_KEY)] })  // baris sah
  const provider = makeProvider(200)  // penyedia menjawab 200
  const b = await build({ db: seed, provider })  // aplikasi dengan keduanya
  const seen: string[] = []  // kumpulan isi respons
  const keep = (r: { body: string }) => void seen.push(r.body)  // pembantu: simpan isi respons

  keep(await put(b, 'anthropic', { apiKey: KEY })) // success
  provider.state.status = 401  // penyedia menolak
  keep(await put(b, 'anthropic', { apiKey: KEY2 })) // invalid
  provider.state.status = 500  // penyedia bermasalah
  keep(await put(b, 'anthropic', { apiKey: KEY2 })) // unavailable
  provider.state.status = new TypeError(`fetch failed for ${KEY}`) // an error that would quote the key if it were logged
  keep(await put(b, 'anthropic', { apiKey: KEY2 }))  // simpan kunci lain
  provider.state.status = 200  // penyedia sehat lagi
  keep(await put(b, 'anthropic', { apiKey: 'x' })) // format
  keep(await put(b, 'openai', { apiKey: KEY })) // wrong provider
  keep(await test_(b, 'anthropic'))  // uji Anthropic
  keep(await test_(b, 'openai'))  // uji OpenAI
  provider.state.status = 401  // penyedia menolak lagi
  keep(await test_(b, 'openai'))  // uji OpenAI ditolak
  keep(await get(b))  // GET
  keep(  // PUT dengan body rusak
    await b.app.inject({  // inject
      method: 'PUT',  // metode PUT
      url: '/api/llm-keys/anthropic',  // alamat
      headers: { ...as('u1'), 'content-type': 'application/json' },  // header JSON
      payload: `{"apiKey":"${KEY2}`, // broken JSON that quotes the key
    }),
  )
  keep(await del(b, 'anthropic'))  // hapus

  const logs = b.logs()  // isi log
  assert.ok(logs.length > 0, 'the logger was active')  // logger aktif
  const ciphertexts = seed.rows(LLM_KEYS_TABLE).map((r) => r.key_encrypted)  // semua ciphertext yang pernah tersimpan
  for (const secret of [KEY, KEY2, OPENAI_KEY, SECRET, PROVIDER_TEXT, 'apiKey', ...ciphertexts]) {  // rahasia yang tidak boleh ada di log
    assert.equal(logs.includes(secret), false, `log contains ${secret.slice(0, 14)}...`)  // tidak muncul
  }
  for (const body of seen) {  // tiap respons
    for (const secret of [KEY, KEY2, OPENAI_KEY, SECRET, PROVIDER_TEXT, 'key_encrypted']) {  // rahasia yang tidak boleh ada di respons
      assert.equal(body.includes(secret), false, `a response contains ${secret.slice(0, 14)}...`)  // tidak muncul
    }
  }
  await b.app.close()  // tutup
})
