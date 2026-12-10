// Tes integrasi: semua route /api/approvals/:id/* menolak ID yang bukan UUID dengan 400 invalid_id sebelum menyentuh database, dan tidak membocorkan pesan galat Postgres.
// Bug yang dicegah: ID sembarang ("abc", injeksi SQL) sampai ke Postgres dan galat 22P02 yang berisi nama kolom bocor ke klien. Source: api/routes/approval.ts dan api/routes/agent-code.ts.
// Database dipalsukan dengan Proxy yang selalu membalas galat bocor. Padanan Laravel: route model binding dengan where('id','uuid'). Jalankan: npx tsx --test tests/approval-invalid-id.test.ts
import test from 'node:test'  // node:test default export
import assert from 'node:assert/strict'  // Pengecekan strict
import Fastify from 'fastify'  // Fastify tanpa server asli
import { approvalRoutes } from '../api/routes/approval.js'  // Route persetujuan
import { agentCodeRoutes } from '../api/routes/agent-code.js'  // Route kode keamanan agen

/**
 * Temuan uji integrasi: `POST /api/approvals/:id/rerun` dengan id yang bukan UUID menjawab 500 dan membocorkan teks
 * galat Postgres. Sekarang semua rute `/api/approvals/:id/*` menolak id itu 400 `invalid_id` sebelum menyentuh
 * database, dan teks galat database tidak pernah sampai ke klien. Semua database di sini tiruan.
 */

const USER_ID = '11111111-2222-3333-4444-555555555555'  // Pengguna uji
const GOOD_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // UUID sah
const PG_LEAK = 'invalid input syntax for type uuid: "SECRET_COLUMN_approval_requests_pkey"'  // Pesan galat bocor yang tidak boleh sampai ke klien
const BAD_IDS = ['abc', '12345', "1' OR '1'='1", '..%2F..%2Fetc', 'g'.repeat(36), `${GOOD_ID}0`, 'a'.repeat(90)]  // Daftar ID jahat: bukan UUID, injeksi SQL, path traversal, terlalu panjang, kelebihan satu karakter

/** DB tiruan: setiap kueri berakhir dengan galat Postgres yang berisi teks rahasia. Mencatat tabel yang disentuh. */
function leakyDb() {
  const calls: string[] = []  // Daftar nama tabel yang disentuh
  const result = { data: null, error: { message: PG_LEAK, code: '22P02' }, count: null }  // Hasil query palsu: galat 22P02 (invalid uuid) yang berisi kata rahasia
  const chain: any = new Proxy(function () {}, {  // Proxy: objek yang menerima pemanggilan berantai apa pun (select, eq, dan seterusnya)
    get(_t, prop) {  // Setiap properti diakses
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(result).then(res, rej)  // Saat di-await, kembalikan hasil galat
      return () => chain  // Metode lain mengembalikan rantai yang sama
    },
    apply() {  // Dipanggil sebagai fungsi
      return chain  // Kembalikan rantai
    },
  })
  return { calls, db: { from: (t: string) => (calls.push(t), chain) } }  // Kembalikan catatan tabel dan db palsu
}

async function build(opts: { user?: boolean } = {}) {  // Membangun app; opsi user=false meniru pengguna belum login
  const { calls, db } = leakyDb()  // Siapkan db bocor
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    if (opts.user !== false) req.user = { id: USER_ID }  // Isi req.user hanya bila login
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan
  return { app, calls }  // Kembalikan app dan catatan tabel
}

const ID_ROUTES: Array<{ method: 'GET' | 'POST'; path: (id: string) => string; payload?: unknown }> = [  // Daftar semua route yang memakai :id
  { method: 'GET', path: (id) => `/api/approvals/${id}` },  // GET persetujuan
  { method: 'POST', path: (id) => `/api/approvals/${id}/approve`, payload: {} },  // Setujui
  { method: 'POST', path: (id) => `/api/approvals/${id}/rerun`, payload: {} },  // Jalankan ulang
  { method: 'POST', path: (id) => `/api/approvals/${id}/mark-sent`, payload: {} },  // Tandai terkirim
  { method: 'POST', path: (id) => `/api/approvals/${id}/not-sent`, payload: {} },  // Tandai tidak terkirim
  { method: 'POST', path: (id) => `/api/approvals/${id}/close`, payload: {} },  // Tutup
  { method: 'POST', path: (id) => `/api/approvals/${id}/reject`, payload: { reason: 'x' } },  // Tolak
  { method: 'POST', path: (id) => `/api/approvals/${id}/regenerate`, payload: {} },  // Buat ulang surat
  { method: 'POST', path: (id) => `/api/approvals/${id}/resolve-claim`, payload: { resolution: 'mark_sent' } },  // Pulihkan klaim
]

test('id bukan UUID: semua rute /api/approvals/:id/* menjawab 400 invalid_id tanpa menyentuh database', async () => {  // Tes: ID bukan UUID dijawab 400 invalid_id oleh semua route dan database tidak disentuh
  const { app, calls } = await build()  // Bangun app
  for (const route of ID_ROUTES) {  // Untuk tiap route
    for (const bad of BAD_IDS) {  // Untuk tiap ID jahat
      const res = await app.inject({ method: route.method, url: route.path(encodeURIComponent(bad)), payload: route.payload as any })  // Kirim permintaan dengan ID di-encode
      const label = `${route.method} ${route.path(bad)}`  // Label untuk pesan gagal
      assert.equal(res.statusCode, 400, label)  // Status 400
      assert.equal(res.json().code, 'invalid_id', label)  // Kode invalid_id
      assert.doesNotMatch(res.body, /uuid|syntax|SECRET|pkey|postgres/i, label)  // Isi respons tidak memuat kata dari galat Postgres
    }
  }
  // Parameter lebih panjang dari 100 karakter ditolak Fastify sendiri (404) sebelum handler berjalan.
  for (const route of ID_ROUTES) {
    const res = await app.inject({ method: route.method, url: route.path('a'.repeat(120)), payload: route.payload as any })  // ID 120 karakter
    assert.ok(res.statusCode === 400 || res.statusCode === 404, `${route.method} ${route.path('a')}: ${res.statusCode}`)  // Boleh 400 atau 404 (tergantung batas panjang URL)
  }
  assert.deepEqual(calls, []) // tidak ada kueri sama sekali
  await app.close()  // Tutup app
})

test('pengguna tanpa login dengan id tidak sah tetap dijawab 401, bukan 400', async () => {  // Tes: pengguna belum login tetap 401, bukan 400 (cek login lebih dulu dari cek ID)
  const { app, calls } = await build({ user: false })  // App tanpa pengguna
  const res = await app.inject({ method: 'POST', url: '/api/approvals/abc/rerun', payload: {} })  // Panggil rerun dengan ID tidak sah
  assert.equal(res.statusCode, 401)  // 401 tidak terautentikasi
  assert.deepEqual(calls, [])  // Database tidak disentuh
  await app.close()  // Tutup app
})

test('UUID sah tetap sampai ke handler (tidak ditolak oleh pemeriksaan id)', async () => {  // Tes: UUID sah (huruf besar pun) tetap sampai ke handler
  const { app, calls } = await build()  // Bangun app
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${GOOD_ID.toUpperCase()}/reject`, payload: { reason: 'x' } })  // Panggil reject dengan UUID huruf besar
  assert.notEqual(res.statusCode, 400)  // Bukan 400
  assert.ok(calls.includes('approval_requests'))  // Tabel approval_requests disentuh
  await app.close()  // Tutup app
})

test('galat database tidak pernah dikirim ke klien: 500 generik pada rerun, mark-sent, approve, pending, history, claim-statuses', async () => {  // Tes: galat database tidak pernah dikirim ke klien; jawabannya 500 generik
  const { app } = await build()  // Bangun app
  const cases: Array<{ method: 'GET' | 'POST'; url: string; payload?: unknown; code?: string }> = [  // Daftar skenario
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/rerun`, payload: {}, code: 'rerun_failed' },  // rerun
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/mark-sent`, payload: {}, code: 'mark_failed' },  // mark-sent
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/not-sent`, payload: {}, code: 'not_sent_failed' },  // not-sent
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/close`, payload: {}, code: 'close_failed' },  // close
    { method: 'GET', url: '/api/approvals/pending', code: 'internal_error' },  // Daftar pending
    { method: 'GET', url: '/api/approvals/history', code: 'internal_error' },  // Riwayat
    { method: 'POST', url: '/api/approvals/claim-statuses', payload: { approval_ids: [GOOD_ID] }, code: 'claims_lookup_failed' },  // Status klaim
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/resolve-claim`, payload: { resolution: 'mark_sent' } },
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/regenerate`, payload: {} },
    { method: 'POST', url: `/api/approvals/${GOOD_ID}/approve`, payload: {} },
  ]
  for (const c of cases) {  // Untuk tiap skenario
    const res = await app.inject({ method: c.method, url: c.url, payload: c.payload as any })  // Kirim permintaan
    assert.doesNotMatch(res.body, /uuid|syntax|SECRET|pkey|22P02/i, `${c.method} ${c.url}: ${res.body}`)  // Isi respons tidak membocorkan galat
    if (c.code) {  // Bila ada kode yang diharapkan
      assert.equal(res.statusCode, 500, c.url)  // Status 500
      assert.equal(res.json().code, c.code, c.url)  // Kode galat generik
    }
  }
  await app.close()  // Tutup app
})

test('POST /api/agent/security-code: id antrean bukan UUID dijawab 400 tanpa menyentuh database', async () => {  // Tes: route kode keamanan agen menolak ID antrean bukan UUID dengan 400
  const { calls, db } = leakyDb()  // Database bocor
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: USER_ID }
  })
  await app.register(agentCodeRoutes, { prefix: '/api/agent', db: db as any })  // Daftarkan route agen
  for (const bad of BAD_IDS) {  // Untuk tiap ID jahat
    const res = await app.inject({ method: 'POST', url: '/api/agent/security-code', payload: { queue_job_id: bad, code: 'AB12CD34' } })  // Kirim ke security-code
    assert.equal(res.statusCode, 400, bad)  // 400
    assert.equal(res.json().error, 'invalid_job')  // Kode invalid_job
    assert.doesNotMatch(res.body, /uuid|syntax|SECRET|pkey/i)  // Tidak ada kebocoran
  }
  assert.deepEqual(calls, [])  // Database tidak disentuh
  await app.close()  // Tutup app
})
