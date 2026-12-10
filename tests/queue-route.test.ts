// Tes integrasi ringan untuk api/routes/queue.ts (POST /api/queue/apply) bersama services/queue.service.ts.
// Jenis: Fastify sungguhan + FakeDb sebagai database; app.inject mengirim permintaan HTTP tanpa port. Jalankan: npx tsx --test tests/queue-route.test.ts
// Padanan Laravel: feature test ($this->postJson(...)->assertStatus(403)) dengan database sqlite memori.
// beforeEach/afterEach = setUp/tearDown di PHPUnit: dijalankan sebelum dan sesudah tiap test.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify: kerangka HTTP backend
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: database palsu di memori
import { queueService } from '../services/queue.service.ts'  // singleton layanan antrean yang klien DB-nya akan ditukar dengan palsu
import { queueRoutes } from '../api/routes/queue.ts'  // plugin rute antrean yang diuji

/**
 * HTTP-level check of POST /api/queue/apply with a fake database behind the real route and service:
 * a client cannot turn a queue row into an approved one by typing approved:true.
 */

let app: FastifyInstance  // app dan db dipakai bersama oleh semua test dalam file
let db: FakeDb
const future = '2999-01-01T00:00:00.000Z'  // persetujuan tidak kedaluwarsa

// setUp: bangun database palsu berisi tiga persetujuan (sah, pending, milik user lain) dan aplikasi Fastify baru.
beforeEach(async () => {
  db = new FakeDb({
    approval_requests: [
      { id: 'ok', user_id: 'u1', job_id: 'j1', application_id: 'app1', status: 'approved', expires_at: future },  // persetujuan sah milik u1, status approved
      { id: 'pend', user_id: 'u1', job_id: 'j1', application_id: 'app1', status: 'pending', expires_at: future },  // persetujuan masih pending
      { id: 'other', user_id: 'u2', job_id: 'j1', application_id: 'app9', status: 'approved', expires_at: future },  // persetujuan milik u2 (user lain)
    ],
  })
  ;(queueService as any).client = db  // tukar klien DB layanan dengan database palsu
  app = Fastify()
  app.addHook('preHandler', async (req) => {  // pengait yang berpura-pura login sebagai u1 (menggantikan middleware auth)
    ;(req as any).user = { id: 'u1' }
  })
  await app.register(queueRoutes, { prefix: '/api/queue' })  // daftarkan rute di awalan /api/queue
})

// tearDown: kembalikan layanan ke keadaan semula dan tutup aplikasi.
afterEach(async () => {
  ;(queueService as any).client = undefined
  await app.close()
})

// Pembantu: kirim POST /apply dengan isi tertentu.
const post = (payload: any) => app.inject({ method: 'POST', url: '/api/queue/apply', payload })

// Perilaku: klien tidak bisa menjadikan tugas "approved" hanya dengan mengetik approved:true; tanpa persetujuan hasilnya hanya isi-formulir.
test('POST /apply dengan approved:true tanpa persetujuan: diterima sebagai isi-formulir-saja, approved dibuang', async () => {
  const res = await post({ job_id: 'j1', approved: true })
  assert.equal(res.statusCode, 200)  // permintaan diterima
  assert.equal(db.rows('automation_queue').length, 1)  // satu baris antrean terbentuk
  assert.equal('approved' in db.rows('automation_queue')[0].payload, false)  // field approved tidak ikut tertulis di payload
})

// Perilaku: persetujuan pending, milik user lain, atau tidak ada ditolak 403 dan tidak ada tugas yang dibuat.
test('POST /apply dengan approval_request_id pending, milik user lain, atau tidak ada: 403 dan tidak ada baris antrean', async () => {
  for (const id of ['pend', 'other', 'tidak-ada']) {
    const res = await post({ job_id: 'j1', approval_request_id: id, approved: true })  // kirim dengan id persetujuan bermasalah
    assert.equal(res.statusCode, 403, id)  // ditolak 403
    assert.equal(res.json().code, 'approval_required')  // kode galat approval_required
  }
  assert.equal(db.rows('automation_queue').length, 0)  // antrean tetap kosong
})

// Perilaku: dengan persetujuan sah, server sendiri yang menulis approved:true di payload.
test('POST /apply dengan persetujuan sah: server yang menulis approved:true', async () => {
  const res = await post({ approval_request_id: 'ok' })
  assert.equal(res.statusCode, 200)  // status 200
  assert.deepEqual(db.rows('automation_queue')[0].payload, {  // payload hanya berisi field yang ditentukan server
    approval_request_id: 'ok', job_id: 'j1', application_id: 'app1', approved: true,
  })
})

// Perilaku: persetujuan sah tidak boleh dipakai untuk lowongan lain.
test('POST /apply: persetujuan untuk lowongan lain ditolak', async () => {
  const res = await post({ approval_request_id: 'ok', job_id: 'j-lain' })
  assert.equal(res.statusCode, 403)  // 403
  assert.equal(db.rows('automation_queue').length, 0)  // tidak ada tugas dibuat
})
