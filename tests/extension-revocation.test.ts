// Berkas tes ini menguji: api/routes/extension.js. Isinya 2 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/extension-revocation.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { extensionRoutes } from '../api/routes/extension.js'  // Impor extensionRoutes dari ../api/routes/extension.js
import { makeExtensionTestDb } from './extension-test-db.js'  // Impor makeExtensionTestDb dari ./extension-test-db.js

const USER_ID = '11111111-2222-3333-4444-555555555555'  // Konstanta data uji USER_ID
const ENV = { SESSION_ENCRYPTION_KEY: 'super_secret_session_key_minimum_32_characters_long' }  // Data uji ENV

function buildApp(db: any, nowMs = Date.parse('2026-11-23T12:00:00Z')) {  // Pembantu tes: fungsi buildApp
  const app = Fastify()  // Panggil Fastify
  app.register(extensionRoutes, {
    prefix: '/api/extension',  // Field prefix pada data uji
    db,
    env: ENV,
    now: () => nowMs,
    authenticatePrimary: async (req: any) => {
      req.user = { id: USER_ID }
    },
  })
  return app
}

// Skenario uji: POST /api/extension/revoke-all mencabut seluruh token v1 lama dan menerbitkan ver baru
test('POST /api/extension/revoke-all mencabut seluruh token v1 lama dan menerbitkan ver baru', async () => {
  const store = makeExtensionTestDb({ user_extension_revocations: [] })  // Siapkan database palsu di memori
  const app = buildApp(store.db)  // Aplikasi ekstensi uji dengan database palsu

  const tok1 = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  assert.equal(tok1.tokenVersion, 1)  // Cek: tok1.tokenVersion sama dengan 1

  const okBefore = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',
    url: '/api/extension/pending-approvals',
    headers: { authorization: `Bearer ${tok1.token}` },
  })
  assert.equal(okBefore.statusCode, 200)  // Cek: okBefore.statusCode sama dengan 200

  const rev = await app.inject({ method: 'POST', url: '/api/extension/revoke-all' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(rev.statusCode, 200)  // Cek: rev.statusCode sama dengan 200
  assert.deepEqual(rev.json(), { revoked: true, minTokenVersion: 2 })  // Cek: rev.json() berisi sama persis dengan { revoked: true, minTokenVersion: 2 }

  // Token v1 lama langsung ditolak (401 token_revoked)
  const blocked = await app.inject({
    method: 'GET',
    url: '/api/extension/pending-approvals',
    headers: { authorization: `Bearer ${tok1.token}` },
  })
  assert.equal(blocked.statusCode, 401)  // Cek: blocked.statusCode sama dengan 401
  assert.equal(blocked.json().code, 'token_revoked')  // Cek: blocked.json().code sama dengan 'token_revoked'

  // Token baru (ver 2) tetap lolos
  const tok2 = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  assert.equal(tok2.tokenVersion, 2)  // Cek: tok2.tokenVersion sama dengan 2
  const okAfter = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',
    url: '/api/extension/pending-approvals',
    headers: { authorization: `Bearer ${tok2.token}` },
  })
  assert.equal(okAfter.statusCode, 200)  // Cek: okAfter.statusCode sama dengan 200
})

// Skenario uji: revoke-all gagal tertutup (503) bila tabel user_extension_revocations belum dimigrasi, sementara penerbitan token tetap aman
test('revoke-all gagal tertutup (503) bila tabel user_extension_revocations belum dimigrasi, sementara penerbitan token tetap aman', async () => {
  const store = makeExtensionTestDb({}, {  // Siapkan database palsu di memori
    failTables: { user_extension_revocations: { code: '42P01', message: 'relation "user_extension_revocations" does not exist' } },
  })
  const app = buildApp(store.db)  // Aplikasi ekstensi uji dengan database palsu

  const tok = await app.inject({ method: 'POST', url: '/api/extension/token' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(tok.statusCode, 200)  // Cek: tok.statusCode sama dengan 200

  const list = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',
    url: '/api/extension/pending-approvals',
    headers: { authorization: `Bearer ${tok.json().token}` },
  })
  assert.equal(list.statusCode, 200)  // Cek: list.statusCode sama dengan 200

  const rev = await app.inject({ method: 'POST', url: '/api/extension/revoke-all' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(rev.statusCode, 503)  // Cek: rev.statusCode sama dengan 503
  assert.equal(rev.json().code, 'revocation_unavailable')  // Cek: rev.json().code sama dengan 'revocation_unavailable'
})
