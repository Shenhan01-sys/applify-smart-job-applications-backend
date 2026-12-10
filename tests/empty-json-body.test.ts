// Tes integrasi untuk installEmptyJsonBodyGuard (api/middleware/empty-json-body): tombol seperti Hubungkan Gmail mengirim POST JSON tanpa isi, yang secara bawaan ditolak Fastify dengan 400.
// Penjaga ini membuat badan kosong diterima tetapi JSON rusak tetap 400. Padanan Laravel: feature test dengan postJson tanpa data. Jalankan: npx tsx --test tests/empty-json-body.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { installEmptyJsonBodyGuard, isEmptyJsonRequest } from '../services/empty-json-body.js'  // Impor installEmptyJsonBodyGuard, isEmptyJsonRequest dari ../services/empty-json-body.js

async function buildApp() {  // Aplikasi Fastify uji dengan penjaga terpasang
  const app = Fastify()  // Panggil Fastify
  installEmptyJsonBodyGuard(app)  // Pasang penjaga badan JSON kosong
  app.post('/echo', async (request) => ({ body: request.body ?? null }))  // Route /echo yang mengembalikan badan
  await app.ready()  // Panggil app.ready
  return app
}

// Tes: POST JSON tanpa isi diterima, bukan 400 FST_ERR_CTP_EMPTY_JSON_BODY
test('POST JSON tanpa isi (pola tombol Hubungkan Gmail) diterima, bukan 400 FST_ERR_CTP_EMPTY_JSON_BODY', async () => {
  const app = await buildApp()  // Bangun aplikasi Fastify uji
  const res = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json', 'content-length': '0' } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(res.json(), { body: null })  // Cek: res.json() berisi sama persis dengan { body: null }
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: badan JSON berisi tetap diurai pengurai bawaan; JSON rusak tetap 400
test('badan JSON berisi tetap diurai pengurai bawaan, JSON rusak tetap 400', async () => {
  const app = await buildApp()  // Bangun aplikasi Fastify uji
  const ok = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{"a":1}' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.deepEqual(ok.json(), { body: { a: 1 } })  // Cek: ok.json() berisi sama persis dengan { body: { a: 1 } }
  const bad = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{rusak' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(bad.statusCode, 400)  // Cek: bad.statusCode sama dengan 400
  const proto = await app.inject({ method: 'POST', url: '/echo', headers: { 'content-type': 'application/json' }, payload: '{"__proto__":{"x":1}}' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(proto.statusCode, 400)  // Cek: proto.statusCode sama dengan 400
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
})

// Tes: isEmptyJsonRequest hanya untuk JSON dengan Content-Length 0
test('isEmptyJsonRequest hanya untuk JSON dengan Content-Length 0', () => {
  assert.equal(isEmptyJsonRequest({ 'content-type': 'application/json; charset=utf-8', 'content-length': '0' }), true)
  assert.equal(isEmptyJsonRequest({ 'content-type': 'application/json', 'content-length': '2' }), false)
  assert.equal(isEmptyJsonRequest({ 'content-type': 'text/plain', 'content-length': '0' }), false)
  assert.equal(isEmptyJsonRequest({}), false)  // Cek: isEmptyJsonRequest({}) sama dengan false
})
