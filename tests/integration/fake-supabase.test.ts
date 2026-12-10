// Tes integrasi: memastikan Supabase tiruan (tests/helpers/fakeSupabase.ts) benar-benar strik seperti PostgREST, supaya tes lain tidak lolos karena tiruan yang terlalu longgar.
// Jenis: tes alat uji (meta-test); bicara HTTP langsung ke server tiruan. Jalan: `npx tsx --test tests/integration/fake-supabase.test.ts`.
// Konsep: tiruan yang longgar menyembunyikan bug (kolom salah ketik lolos). Tes ini menjaga agar tiruannya tetap menolak yang akan ditolak Postgres sungguhan.
import './../helpers/offlineGuard.ts'  // memuat penjaga offline sebelum yang lain
import { test, after } from 'node:test'  // test dan after dari node:test
import assert from 'node:assert/strict'  // assert strict
import { startFakeSupabase } from '../helpers/fakeSupabase.ts'  // fungsi penyalaan server Supabase tiruan

/**
 * Supabase tiruan harus benar-benar strik, kalau tidak ia hanya mengulang kesalahan FakeDb yang longgar.
 * Tes ini bicara HTTP langsung ke tiruan itu dan memastikan ia menolak yang akan ditolak PostgREST sungguhan.
 */
const fake = await startFakeSupabase()  // nyalakan server tiruan (top-level await)
after(() => fake.close())  // matikan server setelah semua tes

const rest = async (method: string, pathAndQuery: string, body?: unknown, headers: Record<string, string> = {}) => {  // rest(): helper request ke /rest/v1 dengan header Prefer return=representation
  const res = await fetch(`${fake.url}/rest/v1/${pathAndQuery}`, {  // kirim request HTTP sungguhan ke server tiruan
    method,
    headers: { 'content-type': 'application/json', prefer: 'return=representation', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()  // baca teks balasan
  return { status: res.status, body: text ? JSON.parse(text) : null }  // kembalikan status dan body JSON
}

const USER = '11111111-1111-4111-8111-111111111111'  // id user contoh

// Perilaku: skema dibaca dari SQL: tabel inti dan tabel migrasi ada, tabel dari migrasi DRAFT tidak.
test('skema dibaca dari SQL: tabel inti dan tabel migrasi ada, tabel DRAFT tidak', () => {
  const names = fake.tableNames()  // nama tabel dikenal
  for (const t of ['approval_requests', 'automation_queue', 'application_logs', 'ai_applications', 'approval_submit_claims', 'agent_security_codes', 'user_form_answers']) {  // tabel yang harus ada
    assert.ok(names.includes(t), `tabel ${t} ada`)  // harapan: tabel ada
  }
  assert.ok(!names.includes('user_llm_keys'), 'tabel dari migrasi DRAFT belum diterapkan, jadi tidak ada')  // harapan: tabel DRAFT belum ada
})

// Perilaku: tabel yang tidak ada dijawab 404 dengan kode PGRST205.
test('tabel yang tidak ada: 404 PGRST205', async () => {
  const r = await rest('GET', 'tabel_fiktif?select=id')  // minta tabel fiktif
  assert.equal(r.status, 404)  // harapan: 404
  assert.equal(r.body.code, 'PGRST205')  // harapan: kode PGRST205
})

// Perilaku: kolom tak dikenal di select, filter, atau isi tulis ditolak.
test('kolom tak dikenal di select, filter, dan isi tulis ditolak', async () => {
  assert.equal((await rest('GET', 'approval_requests?select=id,kolom_fiktif')).body.code, '42703')  // select kolom fiktif: 42703
  assert.equal((await rest('GET', 'approval_requests?kolom_fiktif=eq.1')).body.code, '42703')  // filter kolom fiktif: 42703
  const ins = await rest('POST', 'application_logs', { user_id: USER, action: 'apply', kolom_fiktif: 1 })  // insert dengan kolom fiktif
  assert.equal(ins.status, 400)  // harapan: 400
  assert.equal(ins.body.code, 'PGRST204')  // harapan: PGRST204
  assert.equal((await rest('PATCH', 'application_logs?user_id=eq.' + USER, { kolom_fiktif: 1 })).body.code, 'PGRST204')  // update dengan kolom fiktif: PGRST204
})

// Perilaku: kolom yang ditambahkan lewat ALTER TABLE di migrasi ikut dikenal.
test('kolom dari migrasi (ALTER TABLE ADD COLUMN) dikenal: profiles.transcript_url', async () => {
  const r = await rest('GET', 'profiles?select=id,transcript_url,portfolio_file_url')  // select kolom hasil migrasi
  assert.equal(r.status, 200)  // harapan: 200
})

// Perilaku: tipe diperiksa: uuid salah, uuid di isi tulis, enum CHECK, dan NOT NULL.
test('tipe diperiksa: uuid salah, boolean salah, enum CHECK, NOT NULL', async () => {
  assert.equal((await rest('GET', 'approval_requests?id=eq.q1')).body.code, '22P02')  // uuid salah di filter: 22P02
  assert.equal((await rest('POST', 'automation_queue', { user_id: 'bukan-uuid', job_type: 'apply' })).body.code, '22P02')  // uuid salah di isi tulis: 22P02
  const badEnum = await rest('POST', 'automation_queue', { user_id: USER, job_type: 'apply', status: 'awaiting_code' })  // status di luar CHECK
  assert.equal(badEnum.body.code, '23514', 'status di luar CHECK ditolak')  // harapan: 23514
  const noJobType = await rest('POST', 'automation_queue', { user_id: USER })  // tanpa job_type
  assert.equal(noJobType.body.code, '23502', 'job_type NOT NULL tanpa default')  // harapan: 23502
})

// Perilaku: default, kunci utama, UNIQUE, serta filter JSON (->>) dan cs dipahami.
test('default, kunci utama, dan UNIQUE bekerja; filter JSON ->> dan cs dipahami', async () => {
  const claim = { approval_request_id: '33333333-3333-4333-8333-333333333333', user_id: USER, channel: 'worker' }  // data klaim contoh
  const first = await rest('POST', 'approval_submit_claims', claim)  // insert pertama
  assert.equal(first.status, 201)  // harapan: 201
  assert.ok(first.body[0].created_at, 'default now()')  // harapan: created_at terisi dari default now()
  const dup = await rest('POST', 'approval_submit_claims', claim)  // insert kedua yang sama
  assert.equal(dup.status, 409)  // harapan: 409
  assert.equal(dup.body.code, '23505')  // harapan: kode 23505

  const q = await rest('POST', 'automation_queue', { user_id: USER, job_type: 'apply', payload: { approval_request_id: 'abc', n: 1 } })  // insert antrean dengan payload JSON
  assert.equal(q.body[0].status, 'pending', 'default status')  // harapan: default status pending
  assert.equal(q.body[0].payload.n, 1)  // harapan: payload tersimpan
  const byPath = await rest('GET', 'automation_queue?payload->>approval_request_id=eq.abc&select=id')  // filter jalur JSON
  assert.equal(byPath.body.length, 1)  // harapan: 1 baris
  const byContains = await rest('GET', 'application_logs?details=cs.' + encodeURIComponent('{"a":1}'))  // filter contains (cs)
  assert.equal(byContains.status, 200)  // harapan: 200
})

// Perilaku: operator filter yang belum didukung gagal keras, bukan diam-diam mengembalikan semua baris.
test('operator filter yang belum didukung gagal keras, tidak diam-diam mengembalikan semua baris', async () => {
  const r = await rest('GET', 'automation_queue?status=fts.pending')  // operator fts tidak ditiru
  assert.equal(r.status, 400)  // harapan: 400
  assert.match(r.body.message, /not supported by the test fake/)  // harapan: pesan menyebut tiruan tidak mendukung
})

// Perilaku: single() pada nol baris dijawab 406 PGRST116 seperti PostgREST.
test('single() pada nol baris: 406 PGRST116, seperti PostgREST', async () => {
  const r = await rest('GET', `approval_requests?id=eq.${'44444444-4444-4444-8444-444444444444'}`, undefined, { accept: 'application/vnd.pgrst.object+json' })  // minta satu objek yang tidak ada
  assert.equal(r.status, 406)  // harapan: 406
  assert.equal(r.body.code, 'PGRST116')  // harapan: PGRST116
})

// Perilaku: token terdaftar diterima oleh /auth/v1/user, lainnya 401.
test('GoTrue: token terdaftar diterima, lainnya 401', async () => {
  fake.addUser('tok', { id: USER, email: 'a@contoh.test' })  // daftarkan user
  const ok = await fetch(`${fake.url}/auth/v1/user`, { headers: { authorization: 'Bearer tok' } })  // token terdaftar
  assert.equal(ok.status, 200)  // harapan: 200
  const bad = await fetch(`${fake.url}/auth/v1/user`, { headers: { authorization: 'Bearer lain' } })  // token lain
  assert.equal(bad.status, 401)  // harapan: 401
})
