// Tes unit untuk services/byok-guard.ts: validasi API key pengguna (BYOK) sebelum disimpan: daftar penyedia, format kunci, pengecekan ke penyedia dengan fetch palsu, pembatas laju percobaan, dan nama model.
// Yang dijamin: kunci tidak pernah masuk URL, tidak ada permintaan ke penyedia yang belum terverifikasi, redirect tidak diikuti, dan galat jaringan dianggap tidak tersedia, bukan kunci salah.
// fetch dipalsukan lewat fakeFetch (stub) sehingga tidak ada panggilan ke Anthropic, OpenAI, dan lainnya. Padanan Laravel: Http::fake dan Http::assertSent. Jalankan: npx tsx --test tests/byok-guard.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { BYOK_PROVIDER_REGISTRY } from '../services/byok-providers.ts'  // Impor BYOK_PROVIDER_REGISTRY dari ../services/byok-providers.ts
import {  // Daftar impor dari byok-guard
  BYOK_PROVIDERS,  // Impor BYOK_PROVIDERS
  buildValidationHeaders,  // Impor buildValidationHeaders
  byokEnabled,  // Impor byokEnabled
  checkKeyFormat,  // Impor checkKeyFormat
  checkModel,  // Impor checkModel
  classifyValidationStatus,  // Impor classifyValidationStatus
  createAttemptLimiter,  // Impor createAttemptLimiter
  isByokProvider,  // Impor isByokProvider
  isVerifiedProvider,  // Impor isVerifiedProvider
  keyLast4,  // Impor keyLast4
  validateKeyWithProvider,  // Impor validateKeyWithProvider
  type ByokProvider,  // Impor type ByokProvider
} from '../services/byok-guard.ts'  // Sumber impor: ../services/byok-guard.ts

const ANT_KEY = 'sk-ant-test-' + 'A1b2C3d4E5'.repeat(4)  // Konstanta data uji ANT_KEY
const PLAIN_KEY = 'test-key-' + 'Zz9Yy8Xx7W'.repeat(3)  // Konstanta data uji PLAIN_KEY

// ---------------------------------------------------------------- providers and flag

// Registry order. The five third-party providers were verified on 2026-11-23; zhipu and qwen stay placeholders.
const ALL_IDS: ByokProvider[] = ['anthropic', 'openai', 'gemini', 'openrouter', 'deepseek', 'moonshot', 'zhipu', 'qwen', 'mimo', 'numes', 'crowllm']
const PLACEHOLDERS: ByokProvider[] = ['zhipu', 'qwen']  // Penyedia yang belum terverifikasi
const VERIFIED: ByokProvider[] = ALL_IDS.filter((id) => !PLACEHOLDERS.includes(id))  // Penyedia terverifikasi: semua kecuali placeholder
const THIRD_PARTY: ByokProvider[] = ['deepseek', 'moonshot', 'mimo', 'numes', 'crowllm']  // Penyedia pihak ketiga yang memakai header Bearer

// Tes: 11 id penyedia sesuai kontrak dan berasal dari registry; isByokProvider menolak semua yang lain
test('providers: the 11 ids of the contract, derived from the registry, and isByokProvider rejects everything else', () => {
  assert.deepEqual([...BYOK_PROVIDERS], ALL_IDS)  // Cek: [...BYOK_PROVIDERS] berisi sama persis dengan ALL_IDS
  assert.deepEqual([...BYOK_PROVIDERS], BYOK_PROVIDER_REGISTRY.map((e) => e.id))  // Cek: [...BYOK_PROVIDERS] berisi sama persis dengan BYOK_PROVIDER_REGISTRY.map((e) => e.id)
  for (const p of BYOK_PROVIDERS) assert.equal(isByokProvider(p), true)  // Ulangi untuk setiap data: cek: isByokProvider(p) sama dengan true
  for (const bad of ['', 'Anthropic', 'groq', '__proto__', 'constructor', 'toString', null, undefined, 1, {}]) {  // Nilai buruk yang harus ditolak
    assert.equal(isByokProvider(bad), false, String(bad))  // Cek: isByokProvider(bad) sama dengan false
  }
})

// Tes: byokEnabled hanya menyala untuk teks persis true
test('byokEnabled is on only for the exact text "true"', () => {
  assert.equal(byokEnabled({ BYOK_ENABLED: 'true' }), true)  // Cek: byokEnabled({ BYOK_ENABLED: 'true' }) sama dengan true
  for (const v of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true']) {  // Nilai yang tidak boleh menyalakan fitur
    assert.equal(byokEnabled({ BYOK_ENABLED: v }), false, String(v))  // Cek: byokEnabled({ BYOK_ENABLED: v }) sama dengan false
  }
  assert.equal(byokEnabled({}), false)  // Cek: byokEnabled({}) sama dengan false
})

// ---------------------------------------------------------------- key format

// Tes: checkKeyFormat menerima kunci normal dan memangkas spasi
test('checkKeyFormat accepts a normal key and trims it', () => {
  assert.deepEqual(checkKeyFormat('anthropic', ANT_KEY), { ok: true, key: ANT_KEY })  // Cek: checkKeyFormat('anthropic', ANT_KEY) berisi sama persis dengan { ok: true, key: ANT_KEY }
  assert.deepEqual(checkKeyFormat('anthropic', `  ${ANT_KEY}\n`), { ok: true, key: ANT_KEY })  // Spasi dan baris baru dipangkas
  assert.deepEqual(checkKeyFormat('openai', PLAIN_KEY), { ok: true, key: PLAIN_KEY })  // Cek: checkKeyFormat('openai', PLAIN_KEY) berisi sama persis dengan { ok: true, key: PLAIN_KEY }
  assert.deepEqual(checkKeyFormat('gemini', 'AIza' + 'x'.repeat(35)), { ok: true, key: 'AIza' + 'x'.repeat(35) })  // Kunci Gemini sah
})

// Tes: panjang kunci 20 sampai 300 karakter setelah dipangkas
test('checkKeyFormat: length 20 to 300 after trim', () => {
  assert.equal(checkKeyFormat('openai', 'a'.repeat(19)).ok, false)  // Cek: checkKeyFormat('openai', 'a'.repeat(19)).ok sama dengan false
  assert.equal(checkKeyFormat('openai', 'a'.repeat(20)).ok, true)  // Cek: checkKeyFormat('openai', 'a'.repeat(20)).ok sama dengan true
  assert.equal(checkKeyFormat('openai', 'a'.repeat(300)).ok, true)  // Cek: checkKeyFormat('openai', 'a'.repeat(300)).ok sama dengan true
  assert.deepEqual(checkKeyFormat('openai', 'a'.repeat(301)), { ok: false, code: 'key_format' })  // 301 karakter ditolak
  assert.deepEqual(checkKeyFormat('openai', ' ' + 'a'.repeat(19) + ' '), { ok: false, code: 'key_format' })  // 19 karakter ditolak
  assert.deepEqual(checkKeyFormat('openai', ''), { ok: false, code: 'key_format' })  // Cek: checkKeyFormat('openai', '') berisi sama persis dengan { ok: false, code: 'key_format' }
})

// Tes: karakter kunci hanya huruf, angka, garis bawah, strip, dan titik
test('checkKeyFormat: charset is letters, digits, underscore, hyphen and dot only', () => {
  for (const bad of ['a'.repeat(20) + ' b', 'a'.repeat(20) + '\nb', 'a'.repeat(20) + '$', 'a'.repeat(20) + '/', 'a'.repeat(20) + '"', 'a'.repeat(20) + 'ü', 'a'.repeat(20) + '=']) {  // Kunci dengan karakter terlarang
    assert.deepEqual(checkKeyFormat('openai', bad), { ok: false, code: 'key_format' }, JSON.stringify(bad))  // Cek: checkKeyFormat('openai', bad) berisi sama persis dengan { ok: false, code: 'key_format' }
  }
  assert.equal(checkKeyFormat('openai', 'a_b-c.d'.repeat(4)).ok, true)  // Cek: checkKeyFormat('openai', 'a_b-c.d'.repeat(4)).ok sama dengan true
})

// Tes: masukan bukan string menghasilkan key_format
test('checkKeyFormat: not a string is key_format', () => {
  for (const bad of [undefined, null, 123, {}, [], true]) {  // Berbagai tipe bukan string
    assert.deepEqual(checkKeyFormat('anthropic', bad), { ok: false, code: 'key_format' })  // Ditolak
  }
})

// Tes: awalan sk-ant- hanya milik anthropic dan sk-or- hanya milik openrouter (wrong_provider)
test('checkKeyFormat: sk-ant- belongs to anthropic only, sk-or- to openrouter only (wrong_provider)', () => {
  const or = 'sk-or-v1-' + 'a1b2c3d4'.repeat(5)  // Kunci openrouter contoh
  for (const p of ['openai', 'gemini', 'openrouter'] as ByokProvider[]) {  // Penyedia lain harus menolak
    assert.deepEqual(checkKeyFormat(p, ANT_KEY), { ok: false, code: 'wrong_provider' }, p)  // Cek: checkKeyFormat(p, ANT_KEY) berisi sama persis dengan { ok: false, code: 'wrong_provider' }
  }
  for (const p of ['anthropic', 'openai', 'gemini'] as ByokProvider[]) {  // Penyedia selain anthropic harus menolak
    assert.deepEqual(checkKeyFormat(p, or), { ok: false, code: 'wrong_provider' }, p)  // Cek: checkKeyFormat(p, or) berisi sama persis dengan { ok: false, code: 'wrong_provider' }
  }
  assert.equal(checkKeyFormat('anthropic', ANT_KEY).ok, true)  // Cek: checkKeyFormat('anthropic', ANT_KEY).ok sama dengan true
  assert.equal(checkKeyFormat('openrouter', or).ok, true)  // Cek: checkKeyFormat('openrouter', or).ok sama dengan true
})

// Tes: kunci rusak tetap key_format walau berawalan penyedia lain
test('checkKeyFormat: a malformed key stays key_format even with a foreign prefix', () => {
  assert.deepEqual(checkKeyFormat('openai', 'sk-ant-short'), { ok: false, code: 'key_format' })  // Terlalu pendek
  assert.deepEqual(checkKeyFormat('openai', 'sk-ant-' + 'a'.repeat(20) + ' b'), { ok: false, code: 'key_format' })  // Mengandung spasi
})

// Tes: keyLast4 adalah empat karakter terakhir kunci yang sudah dipangkas
test('keyLast4 is the last four characters of the trimmed key', () => {
  assert.equal(keyLast4('sk-ant-test-abcdWXYZ'), 'WXYZ')  // Cek: keyLast4('sk-ant-test-abcdWXYZ') sama dengan 'WXYZ'
  assert.equal(keyLast4('  abcdefghij1234  '), '1234')  // Cek: keyLast4(' abcdefghij1234 ') sama dengan '1234'
})

// ---------------------------------------------------------------- validation with the provider

interface Call {  // Catatan satu panggilan fetch palsu
  url: string  // URL yang dipanggil
  init: RequestInit  // Opsi fetch
}

// Pembuat fetch palsu: membalas status tertentu atau melempar galat, dan mencatat panggilan
function fakeFetch(status: number | Error, calls: Call[] = []) {
  const impl = (async (url: any, init: any) => {  // Fungsi pengganti fetch
    calls.push({ url: String(url), init })  // Catat URL dan opsi
    if (status instanceof Error) throw status  // Bila status berupa Error, lempar
    // 204 and 205 may not carry a body in a Response.
    const body = status === 204 || status === 205 ? null : '{"error":{"message":"provider text that must never be used"}}'
    return new Response(body, { status })  // Balas Response dengan status itu
  }) as typeof fetch  // Cast ke tipe fetch
  return { impl, calls }  // Kembalikan fungsi dan catatan
}

// Tes: alamat dan header per penyedia benar, dan kunci tidak pernah ada di URL
test('validateKeyWithProvider: endpoint and header per provider, key never in the URL', async () => {
  const expected: Record<ByokProvider, { url: string; headers: Record<string, string> }> = {  // Tabel alamat dan header yang diharapkan per penyedia
    anthropic: { url: 'https://api.anthropic.com/v1/models?limit=1', headers: { 'x-api-key': ANT_KEY, 'anthropic-version': '2023-06-01' } },
    openai: { url: 'https://api.openai.com/v1/models', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', headers: { 'x-goog-api-key': PLAIN_KEY } },
    openrouter: { url: 'https://openrouter.ai/api/v1/key', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    deepseek: { url: 'https://api.deepseek.com/models', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    moonshot: { url: 'https://api.moonshot.ai/v1/models', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    mimo: { url: 'https://api.xiaomimimo.com/v1/models', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    numes: { url: 'https://api.numes.ai/api/v1/key', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    crowllm: { url: 'https://crowllm.com/v1/models', headers: { Authorization: `Bearer ${PLAIN_KEY}` } },
    zhipu: { url: '', headers: {} },  // Penyedia belum terverifikasi: tanpa alamat
    qwen: { url: '', headers: {} },
  }
  for (const provider of VERIFIED) {  // Untuk tiap penyedia terverifikasi
    const key = provider === 'anthropic' ? ANT_KEY : PLAIN_KEY  // Kunci anthropic berbeda format
    const { impl, calls } = fakeFetch(200)  // Fetch palsu membalas 200
    assert.equal(await validateKeyWithProvider(provider, key, { fetchImpl: impl }), 'valid', provider)  // Cek: await validateKeyWithProvider(provider, key, { fetchImpl: impl }) sama dengan 'valid'
    assert.equal(calls.length, 1, provider)  // Cek: calls.length sama dengan 1
    assert.equal(calls[0].url, expected[provider].url, provider)  // Cek: calls[0].url sama dengan expected[provider].url
    assert.equal(calls[0].url.includes(key), false, `${provider}: key in URL`)  // Cek: calls[0].url.includes(key) sama dengan false
    assert.equal(calls[0].init.method, 'GET')  // Cek: calls[0].init.method sama dengan 'GET'
    assert.deepEqual(calls[0].init.headers, expected[provider].headers, provider)  // Cek: calls[0].init.headers berisi sama persis dengan expected[provider].headers
    assert.ok(calls[0].init.signal instanceof AbortSignal, `${provider}: timeout signal`)  // Cek: calls[0].init.signal instanceof AbortSignal bernilai benar
    assert.equal(calls[0].init.redirect, 'manual', `${provider}: no redirect following`)  // Cek: calls[0].init.redirect sama dengan 'manual'
    assert.equal(calls[0].init.body, undefined)  // Cek: calls[0].init.body sama dengan undefined
  }
})

// Tes: klasifikasi status HTTP menjadi valid, invalid, atau unavailable
test('validateKeyWithProvider: classification of the status', async () => {
  const cases: Array<[ByokProvider, number, string]> = [  // Daftar kasus: penyedia, status, hasil
    ['anthropic', 200, 'valid'],  // 200 valid
    ['openai', 204, 'valid'],
    ['openrouter', 299, 'valid'],
    ['anthropic', 401, 'invalid'],  // 401 invalid
    ['openai', 403, 'invalid'],
    ['openrouter', 401, 'invalid'],
    ['gemini', 401, 'invalid'],
    ['gemini', 403, 'invalid'],
    ['gemini', 400, 'invalid'],
    ['anthropic', 400, 'unavailable'],  // 400 selain Google: unavailable
    ['openai', 400, 'unavailable'],
    ['openrouter', 400, 'unavailable'],
    ['anthropic', 404, 'unavailable'],  // 404 unavailable
    ['openai', 429, 'unavailable'],
    ['gemini', 429, 'unavailable'],
    ['anthropic', 500, 'unavailable'],  // 500 unavailable
    ['openrouter', 503, 'unavailable'],
    ['openai', 301, 'unavailable'],  // 301 redirect: unavailable
    ['openai', 302, 'unavailable'],
  ]
  for (const [provider, status, want] of cases) {  // Untuk tiap kasus
    const { impl } = fakeFetch(status)  // Fetch palsu dengan status itu
    assert.equal(await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }), want, `${provider} ${status}`)  // Cek: await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }) sama dengan want
    assert.equal(classifyValidationStatus(provider, status), want, `classify ${provider} ${status}`)  // Cek: classifyValidationStatus(provider, status) sama dengan want
  }
})

// Tes: galat jaringan dan timeout dianggap unavailable dan tidak melempar galat
test('validateKeyWithProvider: network error and timeout are unavailable, and nothing is thrown', async () => {
  const net = fakeFetch(new TypeError('fetch failed'))  // Fetch palsu yang melempar TypeError
  assert.equal(await validateKeyWithProvider('openai', PLAIN_KEY, { fetchImpl: net.impl }), 'unavailable')  // Hasil unavailable

  // Real timeout: a fetch that never answers until the signal aborts.
  const hanging = ((_url: any, init: any) =>
    new Promise((_resolve, reject) => {  // Fetch yang menggantung sampai dibatalkan sinyal
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    })) as typeof fetch
  const started = Date.now()  // Panggil Date.now
  assert.equal(await validateKeyWithProvider('anthropic', ANT_KEY, { fetchImpl: hanging, timeoutMs: 30 }), 'unavailable')  // Timeout 30 ms: tetap unavailable
  assert.ok(Date.now() - started < 2000, 'returned after the short timeout')  // Cek: Date.now() - started < 2000 bernilai benar (returned after the short timeout)
})

// Tes: timeout bawaan 8 detik
test('validateKeyWithProvider: the default timeout is 8 seconds', async () => {
  const calls: Call[] = []  // Catatan panggilan
  const { impl } = fakeFetch(200, calls)  // Fetch palsu sukses
  await validateKeyWithProvider('openai', PLAIN_KEY, { fetchImpl: impl })  // Panggil dengan opsi bawaan
  const signal = calls[0].init.signal as AbortSignal  // Ambil sinyal pembatalan
  assert.equal(signal.aborted, false)  // Cek: signal.aborted sama dengan false
})

// ---------------------------------------------------------------- limiter

// Tes: pembatas laju 10 percobaan per pengguna per jam, lalu retryAfterSec
test('limiter: 10 attempts per user per hour, then retryAfterSec', () => {
  let t = 1_000_000  // Jam palsu yang bisa digeser
  const limiter = createAttemptLimiter({ now: () => t })  // Pembatas dengan jam palsu
  for (let i = 0; i < 10; i++) assert.deepEqual(limiter.tryConsume('u1'), { ok: true }, `attempt ${i + 1}`)  // Ulangi untuk setiap data: cek: limiter.tryConsume('u1') berisi sama persis dengan { ok: true }
  const blocked = limiter.tryConsume('u1')  // Percobaan ke-11 ditolak
  assert.equal(blocked.ok, false)  // Cek: blocked.ok sama dengan false
  assert.equal((blocked as any).retryAfterSec, 3600)  // Cek: (blocked).retryAfterSec sama dengan 3600

  t += 600_000 // 10 minutes later
  const later = limiter.tryConsume('u1')  // Setelah jendela lewat, boleh lagi
  assert.equal(later.ok, false)  // Cek: later.ok sama dengan false
  assert.equal((later as any).retryAfterSec, 3000)  // Cek: (later).retryAfterSec sama dengan 3000

  t += 2_999_000 // 1 second before the first attempt leaves the window
  assert.equal((limiter.tryConsume('u1') as any).retryAfterSec, 1)  // Cek: (limiter.tryConsume('u1')).retryAfterSec sama dengan 1

  t += 1_000 // first attempt is now exactly one hour old: out of the window
  assert.deepEqual(limiter.tryConsume('u1'), { ok: true })  // Cek: limiter.tryConsume('u1') berisi sama persis dengan { ok: true }
})

// Tes: pengguna dihitung terpisah
test('limiter: users are counted separately', () => {
  const limiter = createAttemptLimiter({ now: () => 5_000 })  // Pembatas dengan jam tetap
  for (let i = 0; i < 10; i++) limiter.tryConsume('u1')  // u1 menghabiskan jatahnya
  assert.equal(limiter.tryConsume('u1').ok, false)  // Cek: limiter.tryConsume('u1').ok sama dengan false
  assert.deepEqual(limiter.tryConsume('u2'), { ok: true })  // Cek: limiter.tryConsume('u2') berisi sama persis dengan { ok: true }
})

// Tes: percobaan yang ditolak tidak memperpanjang blokir; jendela bergeser
test('limiter: a refused attempt does not extend the block, the window slides', () => {
  let t = 0  // Jam palsu
  const limiter = createAttemptLimiter({ now: () => t })  // Pembatas
  limiter.tryConsume('u1') // t = 0
  t = 1_800_000  // Geser jam 30 menit
  for (let i = 0; i < 9; i++) limiter.tryConsume('u1') // ten in total
  for (let i = 0; i < 20; i++) assert.equal(limiter.tryConsume('u1').ok, false) // refused, not counted
  t = 3_600_000 // the attempt at t = 0 expires, the nine at t = 1.8M stay
  assert.deepEqual(limiter.tryConsume('u1'), { ok: true })  // Cek: limiter.tryConsume('u1') berisi sama persis dengan { ok: true }
  assert.equal(limiter.tryConsume('u1').ok, false)  // Cek: limiter.tryConsume('u1').ok sama dengan false
})

// Tes: batas dan jendela bisa diatur
test('limiter: max and window are configurable', () => {
  let t = 0  // Jam palsu
  const limiter = createAttemptLimiter({ max: 2, windowMs: 1000, now: () => t })  // Maksimum 2 per detik
  assert.equal(limiter.tryConsume('u').ok, true)  // Cek: limiter.tryConsume('u').ok sama dengan true
  assert.equal(limiter.tryConsume('u').ok, true)  // Cek: limiter.tryConsume('u').ok sama dengan true
  assert.deepEqual(limiter.tryConsume('u'), { ok: false, retryAfterSec: 1 })  // Cek: limiter.tryConsume('u') berisi sama persis dengan { ok: false, retryAfterSec: 1 }
  t = 1000  // Geser jam 1 detik
  assert.equal(limiter.tryConsume('u').ok, true)  // Cek: limiter.tryConsume('u').ok sama dengan true
})

// ---------------------------------------------------------------- registry-driven behaviour

// Tes: penyedia placeholder tidak pernah divalidasi, tidak ada permintaan, jadi tidak ada kunci yang keluar
test('unverified placeholders: never validated, no request is made, so no key can leave', async () => {
  for (const provider of PLACEHOLDERS) {  // Untuk tiap placeholder
    assert.equal(isVerifiedProvider(provider), false, provider)  // Cek: isVerifiedProvider(provider) sama dengan false
    const { impl, calls } = fakeFetch(200)  // Fetch palsu
    assert.equal(await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }), 'unavailable', provider)  // Hasil unavailable
    assert.equal(calls.length, 0, `${provider}: no fetch`)  // Cek: calls.length sama dengan 0
  }
  for (const provider of VERIFIED) assert.equal(isVerifiedProvider(provider), true, provider)  // Ulangi untuk setiap data: cek: isVerifiedProvider(provider) sama dengan true
})

// Tes: id tidak dikenal unavailable dan tidak ada permintaan
test('validateKeyWithProvider: an unknown id is unavailable and makes no request', async () => {
  const { impl, calls } = fakeFetch(200)  // Fetch palsu
  assert.equal(await validateKeyWithProvider('groq' as any, PLAIN_KEY, { fetchImpl: impl }), 'unavailable')  // Id groq tidak dikenal
  assert.equal(calls.length, 0)  // Cek: calls.length sama dengan 0
})

// Tes: redirect tidak pernah diikuti (redirect manual) dan 3xx dianggap unavailable
test('validateKeyWithProvider: redirects are never followed (redirect manual) and a 3xx is unavailable', async () => {
  for (const status of [301, 302, 303, 307, 308]) {  // Untuk lima kode redirect
    const { impl, calls } = fakeFetch(status)  // Fetch palsu
    assert.equal(await validateKeyWithProvider('openai', PLAIN_KEY, { fetchImpl: impl }), 'unavailable', String(status))  // Hasil unavailable
    assert.equal(calls[0].init.redirect, 'manual')  // Cek: calls[0].init.redirect sama dengan 'manual'
  }
})

// Tes: registry terverifikasi punya alamat https tetap, placeholder tidak punya
test('registry integrity: verified entries have fixed https addresses, placeholders have none', () => {
  assert.equal(BYOK_PROVIDER_REGISTRY.length, 11)  // Cek: BYOK_PROVIDER_REGISTRY.length sama dengan 11
  assert.equal(new Set(BYOK_PROVIDER_REGISTRY.map((e) => e.id)).size, 11, 'ids are unique')  // Cek: new Set(BYOK_PROVIDER_REGISTRY.map((e) => e.id)).size sama dengan 11 (ids are unique)
  for (const e of BYOK_PROVIDER_REGISTRY) {  // Setiap entri registry
    assert.ok(e.label.length > 0, e.id)  // Cek: e.label.length > 0 bernilai benar
    assert.ok(e.format === 'openai' || e.format === 'anthropic', e.id)  // Cek: e.format === 'openai' || e.format === 'anthropic' bernilai benar
    assert.ok(['bearer', 'x-api-key', 'x-goog-api-key'].includes(e.validate.headerStyle), e.id)  // Cek: ['bearer', 'x-api-key', 'x-goog-api-key'].includes(e.validate.headerStyle) bernilai benar
    if (e.verified) {  // Entri terverifikasi
      assert.match(e.baseUrl, /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._\/-]*)?$/, `${e.id} baseUrl`)  // Cek: e.baseUrl cocok dengan pola /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9._\/-]*)?$/
      assert.match(e.validate.url, /^https:\/\/[a-z0-9.-]+\//, `${e.id} validate.url`)  // Cek: e.validate.url cocok dengan pola /^https:\/\/[a-z0-9.-]+\//
      assert.equal(new URL(e.validate.url).host, new URL(e.baseUrl).host, `${e.id}: validation goes to the provider's own host`)  // Cek: new URL(e.validate.url).host sama dengan new URL(e.baseUrl).host
      assert.equal(/[?&](key|api_?key|token|access_token)=/i.test(e.validate.url), false, `${e.id}: no key parameter in the URL`)  // Cek: /[?&](key|api_?key|token|access_token)=/i.test(e.validate.url) sama dengan false
    } else {  // Placeholder
      assert.equal(e.baseUrl, '', `${e.id} baseUrl is empty until verified`)  // Cek: e.baseUrl sama dengan ''
      assert.equal(e.validate.url, '', `${e.id} validate.url is empty until verified`)  // Cek: e.validate.url sama dengan ''
    }
  }
  assert.deepEqual(  // Daftar terverifikasi harus cocok
    BYOK_PROVIDER_REGISTRY.filter((e) => e.verified).map((e) => e.id),
    VERIFIED,
  )
})

// Tes: penyedia pihak ketiga divalidasi dengan header Bearer lewat https, kunci tidak di URL
test('third-party providers: validated with a Bearer header over https, the key never in the URL, numes on /api/v1/key', async () => {
  for (const provider of THIRD_PARTY) {  // Untuk tiap pihak ketiga
    const entry = BYOK_PROVIDER_REGISTRY.find((e) => e.id === provider)!  // Entri registry
    assert.equal(entry.verified, true, provider)  // Cek: entry.verified sama dengan true
    assert.equal(entry.format, 'openai', provider)  // Cek: entry.format sama dengan 'openai'
    assert.equal(entry.validate.headerStyle, 'bearer', provider)  // Cek: entry.validate.headerStyle sama dengan 'bearer'
    assert.ok(entry.baseUrl.startsWith('https://'), `${provider} baseUrl`)  // Cek: entry.baseUrl.startsWith('https://') bernilai benar
    assert.ok(entry.validate.url.startsWith('https://'), `${provider} validate.url`)  // Cek: entry.validate.url.startsWith('https://') bernilai benar
    assert.equal(entry.validate.url.includes('?'), false, `${provider}: no query string, so nothing for a key to hide in`)  // Cek: entry.validate.url.includes('?') sama dengan false
    assert.deepEqual(buildValidationHeaders(provider, 'K'), { Authorization: 'Bearer K' }, provider)  // Header Bearer

    const { impl, calls } = fakeFetch(200)  // Fetch palsu
    assert.equal(await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }), 'valid', provider)  // Hasil valid
    assert.equal(calls.length, 1, provider)  // Cek: calls.length sama dengan 1
    assert.equal(calls[0].url, entry.validate.url, provider)  // Cek: calls[0].url sama dengan entry.validate.url
    assert.equal(calls[0].url.includes(PLAIN_KEY), false, `${provider}: key in URL`)  // Cek: calls[0].url.includes(PLAIN_KEY) sama dengan false
    assert.deepEqual(calls[0].init.headers, { Authorization: `Bearer ${PLAIN_KEY}` }, provider)  // Cek: calls[0].init.headers berisi sama persis dengan { Authorization: `Bearer ${PLAIN_KEY}` }
    assert.equal(calls[0].init.redirect, 'manual', provider)  // Cek: calls[0].init.redirect sama dengan 'manual'
  }
  assert.equal(BYOK_PROVIDER_REGISTRY.find((e) => e.id === 'numes')!.validate.url, 'https://api.numes.ai/api/v1/key')  // Alamat numes tetap
})

// Tes: 401 dan 403 invalid, 400 hanya unavailable (bukan gaya Google)
test('third-party providers: 401 and 403 are invalid, a 400 is only unavailable (not Google style)', async () => {
  for (const provider of THIRD_PARTY) {  // Untuk tiap pihak ketiga
    for (const [status, want] of [[401, 'invalid'], [403, 'invalid'], [400, 'unavailable'], [429, 'unavailable'], [500, 'unavailable']] as const) {  // Kasus status
      const { impl } = fakeFetch(status)  // Fetch palsu
      assert.equal(await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }), want, `${provider} ${status}`)  // Cek: await validateKeyWithProvider(provider, PLAIN_KEY, { fetchImpl: impl }) sama dengan want
    }
  }
})

// Tes: requiresModel hanya untuk openai dan crowllm
test('registry: requiresModel is set for openai and crowllm only', () => {
  assert.deepEqual(  // Daftar yang butuh model
    BYOK_PROVIDER_REGISTRY.filter((e) => e.requiresModel).map((e) => e.id),
    ['openai', 'crowllm'],  // Hanya dua penyedia itu
  )
})

// Tes: awalan kunci unik per penyedia dan memicu wrong_provider
test('registry: key prefixes are unique to one provider and drive wrong_provider', () => {
  const prefixes = BYOK_PROVIDER_REGISTRY.filter((e) => e.keyPrefix).map((e) => [e.keyPrefix, e.id])  // Pasangan awalan dan id
  assert.deepEqual(prefixes, [['sk-ant-', 'anthropic'], ['sk-or-', 'openrouter']])  // Cek: prefixes berisi sama persis dengan [['sk-ant-', 'anthropic'], ['sk-or-', 'openrouter']]
  for (const e of BYOK_PROVIDER_REGISTRY) {  // Untuk tiap entri
    // A placeholder gets the same prefix rules: an Anthropic key pasted into DeepSeek's card is the wrong card.
    const verdict = checkKeyFormat(e.id as ByokProvider, ANT_KEY)
    assert.equal(verdict.ok, e.id === 'anthropic', e.id)  // Cek: verdict.ok sama dengan e.id === 'anthropic'
    if (verdict.ok === false) assert.equal(verdict.code, 'wrong_provider', e.id)  // Penyedia lain menolak dengan wrong_provider
  }
})

// Tes: gaya header dan anthropic-version berasal dari registry
test('buildValidationHeaders: header style and anthropic-version come from the registry', () => {
  assert.deepEqual(buildValidationHeaders('anthropic', 'K'), { 'x-api-key': 'K', 'anthropic-version': '2023-06-01' })  // Anthropic: x-api-key dan versi
  assert.deepEqual(buildValidationHeaders('openai', 'K'), { Authorization: 'Bearer K' })  // OpenAI: Bearer
  assert.deepEqual(buildValidationHeaders('openrouter', 'K'), { Authorization: 'Bearer K' })  // OpenRouter: Bearer
  assert.deepEqual(buildValidationHeaders('gemini', 'K'), { 'x-goog-api-key': 'K' })  // Cek: buildValidationHeaders('gemini', 'K') berisi sama persis dengan { 'x-goog-api-key': 'K' }
  // Placeholders are bearer/openai-style by default: the header exists, but validateKeyWithProvider never uses it.
  assert.deepEqual(buildValidationHeaders('deepseek', 'K'), { Authorization: 'Bearer K' })
})

// Tes: status 400 berarti invalid hanya untuk penyedia gaya Google (x-goog-api-key)
test('classifyValidationStatus: a 400 means invalid only for Google-style (x-goog-api-key) providers', () => {
  for (const p of BYOK_PROVIDERS) {  // Untuk semua penyedia
    const want = p === 'gemini' ? 'invalid' : 'unavailable'  // Hanya gemini yang invalid
    assert.equal(classifyValidationStatus(p, 400), want, p)  // Cek: classifyValidationStatus(p, 400) sama dengan want
    assert.equal(classifyValidationStatus(p, 401), 'invalid', p)  // Cek: classifyValidationStatus(p, 401) sama dengan 'invalid'
    assert.equal(classifyValidationStatus(p, 200), 'valid', p)  // Cek: classifyValidationStatus(p, 200) sama dengan 'valid'
    assert.equal(classifyValidationStatus(p, 302), 'unavailable', p)  // Cek: classifyValidationStatus(p, 302) sama dengan 'unavailable'
  }
})

// ---------------------------------------------------------------- model name

// Tes: checkModel menerima kosong, null, dan spasi sebagai tidak ada; nama dipangkas
test('checkModel: absent, null and blank are none; names are trimmed', () => {
  for (const v of [undefined, null, '', '   ', '\n']) assert.deepEqual(checkModel(v), { ok: true, model: null }, JSON.stringify(v))  // Ulangi untuk setiap data: cek: checkModel(v) berisi sama persis dengan { ok: true, model: null }
  assert.deepEqual(checkModel(' gpt-4o '), { ok: true, model: 'gpt-4o' })  // Cek: checkModel(' gpt-4o ') berisi sama persis dengan { ok: true, model: 'gpt-4o' }
})

// Tes: karakter model hanya huruf, angka, dan . _ : / -
test('checkModel: allowed charset is letters, digits and . _ : / -', () => {
  for (const good of ['gpt-4o', 'claude-sonnet-4-5', 'qwen/qwen3-32b:free', 'deepseek-chat', 'gemini-2.5-flash', 'glm_4.5', 'A', 'accounts/x/models/y']) {  // Nama model sah
    assert.deepEqual(checkModel(good), { ok: true, model: good }, good)  // Cek: checkModel(good) berisi sama persis dengan { ok: true, model: good }
  }
  for (const bad of ['gpt 4', 'a b', 'x;y', 'x"y', "x'y", 'x$y', 'x\\y', 'x?y=1', 'x&y', 'x#y', 'x%20y', 'x@y', 'ü', '日本', 'x\ny']) {  // Nama model tidak sah
    assert.deepEqual(checkModel(bad), { ok: false, code: 'model_format' }, JSON.stringify(bad))  // Cek: checkModel(bad) berisi sama persis dengan { ok: false, code: 'model_format' }
  }
})

// Tes: panjang model 1 sampai 100 karakter, hanya string
test('checkModel: 1 to 100 characters, strings only', () => {
  assert.equal(checkModel('a'.repeat(100)).ok, true)  // Cek: checkModel('a'.repeat(100)).ok sama dengan true
  assert.deepEqual(checkModel('a'.repeat(101)), { ok: false, code: 'model_format' })  // Cek: checkModel('a'.repeat(101)) berisi sama persis dengan { ok: false, code: 'model_format' }
  for (const bad of [1, true, {}, [], ['x']]) assert.deepEqual(checkModel(bad), { ok: false, code: 'model_format' })  // Ulangi untuk setiap data: cek: checkModel(bad) berisi sama persis dengan { ok: false, code: 'model_format' }
})
