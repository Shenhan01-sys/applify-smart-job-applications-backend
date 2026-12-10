// Tes unit untuk verifyToken (api/middleware/auth.ts): memverifikasi token Supabase dengan percobaan ulang bila jaringan gagal.
// Yang dijamin: token salah dijawab 401 tanpa mencoba ulang; gangguan jaringan dicoba lagi lalu 503 (bukan 401), supaya pengguna tidak dikeluarkan akibat gangguan sesaat.
// Pemanggil Supabase dipalsukan dengan fungsi biasa (stub). Padanan Laravel: middleware auth:sanctum yang dites dengan Http::fake. Jalankan: npx tsx --test tests/auth-middleware.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { verifyToken } from '../api/middleware/auth.ts'  // Impor verifyToken dari ../api/middleware/auth.ts

// Pengguna palsu hasil verifikasi
const user = { id: 'u1' }

// Tes: token sah lolos pada percobaan pertama
test('token sah: lolos pada percobaan pertama', async () => {
  // Penghitung panggilan
  let calls = 0
  // Pemanggil palsu langsung sukses
  const r = await verifyToken(async () => { calls++; return { data: { user }, error: null } }, 't', 0)
  assert.deepEqual(r, { ok: true, user })  // Cek: r berisi sama persis dengan { ok: true, user }
  assert.equal(calls, 1)  // Cek: calls sama dengan 1
})

// Tes: token ditolak Supabase (4xx) dijawab 401 tanpa percobaan ulang
test('token ditolak Supabase (4xx): 401 tanpa percobaan ulang', async () => {
  // Penghitung panggilan
  let calls = 0
  // Pemanggil palsu membalas galat token tidak valid
  const r = await verifyToken(async () => { calls++; return { data: { user: null }, error: { message: 'invalid JWT', status: 403 } } }, 't', 0)
  assert.deepEqual(r, { ok: false, status: 401, error: 'Invalid token' })  // Cek: r berisi sama persis dengan { ok: false, status: 401, error: 'Invalid token' }
  assert.equal(calls, 1)  // Cek: calls sama dengan 1
})

// Tes: fetch failed sekali dicoba lagi lalu lolos
test('fetch failed sekali (uji klik 20 November 2026): dicoba lagi lalu lolos', async () => {
  // Penghitung panggilan
  let calls = 0
  // Pemanggil palsu
  const r = await verifyToken(async () => {
    // Hitung panggilan
    calls++
    // Gagal pada panggilan pertama
    if (calls === 1) throw new TypeError('fetch failed')
    // Berhasil pada panggilan kedua
    return { data: { user }, error: null }
  }, 't', 0)
  assert.equal(r.ok, true)  // Cek: r.ok sama dengan true
  assert.equal(calls, 2)  // Cek: calls sama dengan 2
})

// Tes: jaringan atau server auth tetap gagal menghasilkan 503, bukan 401
test('jaringan atau server auth tetap gagal: 503, bukan 401', async () => {
  // Penghitung panggilan
  let calls = 0
  // Pemanggil palsu selalu melempar fetch failed
  const thrown = await verifyToken(async () => { calls++; throw new TypeError('fetch failed') }, 't', 0)
  assert.equal(thrown.ok, false)  // Cek: thrown.ok sama dengan false
  assert.equal(!thrown.ok && thrown.status, 503)  // Cek: (!thrown.ok && thrown.status) sama dengan 503
  assert.equal(calls, 2)  // Cek: calls sama dengan 2
  // Galat fetch failed yang dibungkus hasil Supabase
  const wrapped = await verifyToken(async () => ({ data: { user: null }, error: { message: 'fetch failed', status: 0 } }), 't', 0)
  assert.equal(!wrapped.ok && wrapped.status, 503)  // Cek: (!wrapped.ok && wrapped.status) sama dengan 503
  // Galat server 502
  const server = await verifyToken(async () => ({ data: { user: null }, error: { message: 'bad gateway', status: 502 } }), 't', 0)
  assert.equal(!server.ok && server.status, 503)  // Cek: (!server.ok && server.status) sama dengan 503
})
