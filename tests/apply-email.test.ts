// FILE TES: tests/apply-email.test.ts. Menguji pengamanan alamat email lamaran: services/email-address.ts (isValidApplyEmail), services/queue-guard.ts (guardQueuePayload, InvalidPayloadError, ApprovalRequiredError, clientErrorReply),
// services/queue.service.ts (addGenericJob) dan rute api/routes/queue.ts. Jenis: tes unit dan integrasi tanpa jaringan; FakeDb; vektor uji dari helpers/emailVectors.ts (sama dengan salinan di worker).
// Cara menjalankan: `npx tsx --test tests/apply-email.test.ts`. Bug yang dicegah: header injection. apply_email masuk ke header To: surat yang dikirim worker lewat Gmail pengguna; CR/LF atau daftar penerima bisa menyisipkan Bcc ke penyerang.
// Padanan Laravel: aturan validasi email:rfc,strict ditambah FormRequest yang menolak karakter kontrol.
import { test, beforeEach, afterEach } from 'node:test'  // test, beforeEach, afterEach bawaan node:test
import assert from 'node:assert/strict'  // assert strict
import { readFileSync } from 'node:fs'  // baca teks kode rute sebagai teks
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify: server uji
import { FakeDb } from './helpers/fakeDb.ts'  // DB palsu
import { APPLY_EMAIL_MAX_LENGTH, isValidApplyEmail } from '../services/email-address.ts'  // validator alamat dan batas panjang
import { QueueService, queueService } from '../services/queue.service.ts'  // layanan antrean (kelas dan singleton)
import {  // penjaga payload antrean dan galatnya
  ApprovalRequiredError,
  InvalidPayloadError,
  clientErrorReply,
  guardQueuePayload,
} from '../services/queue-guard.ts'
import { queueRoutes } from '../api/routes/queue.ts'  // rute antrean asli
import {  // vektor uji alamat: diterima, 254 karakter, dan kelompok yang ditolak
  ACCEPTED, ADDR_254, BREAK_VECTORS, LENGTH_VECTORS, LIST_AND_SYNTAX_VECTORS, REJECTED, TYPE_VECTORS,
} from './helpers/emailVectors.ts'

/**
 * apply_email of an email_apply job goes into the To: header of the message the worker sends from the
 * user's Gmail. The queue guard must refuse anything that is not exactly one plain address (header
 * injection by direct API calls). The vectors (helpers/emailVectors.ts) are the same file as
 * worker/tests/helpers/emailVectors.ts, which checks the worker-side copy of the rule.
 */

const NOW = new Date('2026-11-18T10:00:00.000Z')  // waktu tetap
const approval = () => ({  // pembuat persetujuan sah milik u1, berlaku sejam
  id: 'a1', user_id: 'u1', job_id: 'j1', application_id: 'app1', status: 'approved', expires_at: '2026-11-18T11:00:00.000Z',
  resume_url: 'https://storage.test/cv.pdf',
})

// Kasus: alamat tunggal yang wajar lolos, termasuk batas 254 karakter dan local part 64.
test('isValidApplyEmail: alamat tunggal yang wajar lolos, termasuk batas 254 karakter dan local part 64', () => {
  assert.equal(ADDR_254.length, APPLY_EMAIL_MAX_LENGTH)  // vektor 254 karakter tepat di batas
  for (const a of ACCEPTED) assert.equal(isValidApplyEmail(a), true, a.slice(0, 40))  // semua alamat sah harus lolos
})

// Kasus: CR/LF, pemisah baris Unicode, dan karakter kontrol ditolak di posisi mana pun.
test('isValidApplyEmail: CR/LF, pemisah baris Unicode, dan karakter kontrol ditolak di posisi mana pun', () => {
  for (const [name, value] of BREAK_VECTORS) assert.equal(isValidApplyEmail(value), false, `${name}: ${JSON.stringify(value)}`)  // semua vektor penyisipan baris harus ditolak
})

// Kasus: daftar penerima, nama tampilan, kurung sudut, kutip, dan bentuk RFC lain ditolak (hanya satu alamat polos).
test('isValidApplyEmail: daftar penerima, nama tampilan, kurung sudut, kutip, dan bentuk RFC lain ditolak', () => {
  for (const [name, value] of LIST_AND_SYNTAX_VECTORS) assert.equal(isValidApplyEmail(value), false, `${name}: ${JSON.stringify(value)}`)  // semua vektor sintaks harus ditolak
})

// Kasus: lebih dari 254 karakter, local part atau label terlalu panjang ditolak.
test('isValidApplyEmail: lebih dari 254 karakter, local part atau label terlalu panjang ditolak', () => {
  assert.equal(`${ADDR_254}e`.length, APPLY_EMAIL_MAX_LENGTH + 1)  // satu karakter di atas batas
  for (const [name, value] of LENGTH_VECTORS) assert.equal(isValidApplyEmail(value), false, name)  // semua vektor panjang ditolak
})

// Kasus: bukan string (angka, objek, larik berisi alamat) ditolak.
test('isValidApplyEmail: bukan string (angka, objek, larik berisi alamat) ditolak', () => {
  for (const [name, value] of TYPE_VECTORS) assert.equal(isValidApplyEmail(value), false, name)  // semua vektor tipe ditolak
})

// Kasus: tidak ada vektor tolak yang lolos, dan daftarnya cukup lengkap.
test('isValidApplyEmail: tidak ada vektor tolak yang lolos, dan daftarnya cukup lengkap', () => {
  const leaked = REJECTED.filter(([, v]) => isValidApplyEmail(v)).map(([n]) => n)  // vektor tolak yang lolos
  assert.deepEqual(leaked, [])  // harus kosong
  assert.ok(REJECTED.length > 100)  // lebih dari 100 vektor
})

// Kasus: email_apply dengan persetujuan sah tetapi apply_email berbahaya: InvalidPayloadError 400 invalid_apply_email.
test('guardQueuePayload: email_apply dengan persetujuan sah tetapi apply_email berbahaya: InvalidPayloadError 400 invalid_apply_email', async () => {
  const db = new FakeDb({ approval_requests: [approval()] })  // DB berisi persetujuan sah
  for (const [name, value] of REJECTED) {  // untuk tiap vektor tolak
    await assert.rejects(  // harus ditolak
      guardQueuePayload(db, 'u1', 'email_apply', { approval_request_id: 'a1', apply_email: value }, NOW),  // penjaga payload antrean
      (e: any) => e instanceof InvalidPayloadError && e.statusCode === 400 && e.code === 'invalid_apply_email',  // galat payload tidak sah, 400, kode invalid_apply_email
      name
    )
  }
})

// Kasus: apply_email tidak dikirim sama sekali ditolak dengan 400.
test('guardQueuePayload: apply_email tidak dikirim sama sekali ditolak dengan 400', async () => {
  const db = new FakeDb({ approval_requests: [approval()] })  // DB berisi persetujuan
  await assert.rejects(  // harus ditolak
    guardQueuePayload(db, 'u1', 'email_apply', { approval_request_id: 'a1' }, NOW),  // payload tanpa apply_email
    (e: any) => e instanceof InvalidPayloadError && e.statusCode === 400  // 400
  )
})

// Kasus: pesan galat 400 tidak memuat nilai yang dikirim klien (cegah refleksi data jahat ke log atau respons).
test('guardQueuePayload: pesan galat 400 tidak memuat nilai yang dikirim klien', async () => {
  const db = new FakeDb({ approval_requests: [approval()] })  // DB berisi persetujuan
  const evil = 'hr@x.test\r\nBcc: attacker@evil.test'  // alamat dengan Bcc terselip
  await assert.rejects(  // harus ditolak
    guardQueuePayload(db, 'u1', 'email_apply', { approval_request_id: 'a1', apply_email: evil }, NOW),
    (e: any) => !e.message.includes('attacker') && !/[\r\n]/.test(e.message)  // pesan tidak memuat penyerang dan tanpa baris baru
  )
})

// Kasus: alamat sah disimpan apa adanya (tidak dipangkas atau diubah huruf); approved ditulis server, bukan klien.
test('guardQueuePayload: alamat sah disimpan apa adanya (tidak dipangkas atau diubah huruf), approved ditulis server', async () => {
  const db = new FakeDb({ approval_requests: [approval()] })  // DB berisi persetujuan
  for (const a of ACCEPTED) {  // untuk tiap alamat sah
    const out = await guardQueuePayload(db, 'u1', 'email_apply', { approval_request_id: 'a1', apply_email: a, approved: false }, NOW)  // klien mengirim approved false
    assert.equal(out.apply_email, a)  // alamat tidak diubah
    assert.equal(out.approved, true)  // approved dipaksa true oleh server
    assert.equal(out.job_id, 'j1')  // id lowongan diambil dari persetujuan
  }
})

// Kasus: persetujuan diperiksa lebih dulu, jadi alamat jelek tanpa persetujuan sah tetap 403.
test('guardQueuePayload: persetujuan diperiksa lebih dulu, jadi alamat jelek tanpa persetujuan sah tetap 403', async () => {
  const db = new FakeDb()  // DB kosong: tidak ada persetujuan
  await assert.rejects(  // harus ditolak
    guardQueuePayload(db, 'u1', 'email_apply', { approval_request_id: 'a1', apply_email: 'a@x.test,b@y.test' }, NOW),  // alamat buruk tanpa persetujuan
    ApprovalRequiredError  // galat persetujuan diperlukan (403)
  )
})

// Kasus: addGenericJob: email_apply dengan alamat berbahaya tidak masuk antrean (satu baris pun); alamat sah masuk.
test('QueueService.addGenericJob: email_apply dengan alamat berbahaya tidak masuk antrean (satu baris pun)', async () => {
  const db = new FakeDb({ approval_requests: [{ ...approval(), expires_at: '2999-01-01T00:00:00.000Z' }] })  // DB dengan persetujuan yang berlaku lama
  const svc = new QueueService(db as any)  // layanan antrean
  for (const [name, value] of REJECTED) {  // untuk tiap vektor tolak
    await assert.rejects(  // harus ditolak
      svc.addGenericJob('u1', 'email_apply', { approval_request_id: 'a1', apply_email: value }),  // tambah job
      InvalidPayloadError,  // galat payload tidak sah
      name
    )
  }
  assert.equal(db.rows('automation_queue').length, 0)  // tabel antrean tetap kosong
  await svc.addGenericJob('u1', 'email_apply', { approval_request_id: 'a1', apply_email: 'hrd@contoh.test' })  // alamat sah
  assert.equal(db.rows('automation_queue').length, 1)  // satu baris masuk
  assert.equal(db.rows('automation_queue')[0].payload.apply_email, 'hrd@contoh.test')  // alamat tersimpan di payload
})

// Kasus: clientErrorReply memetakan galat ke balasan klien: 403, 400, atau null (berarti 500).
test('clientErrorReply: ApprovalRequiredError 403, InvalidPayloadError 400, galat lain null (jawaban 500)', () => {
  assert.deepEqual(clientErrorReply(new ApprovalRequiredError('x')), { statusCode: 403, body: { error: 'x', code: 'approval_required' } })  // persetujuan: 403
  assert.deepEqual(clientErrorReply(new InvalidPayloadError('y', 'invalid_apply_email')), {  // payload tidak sah: 400
    statusCode: 400, body: { error: 'y', code: 'invalid_apply_email' },
  })
  assert.equal(clientErrorReply(new InvalidPayloadError('z'))?.body.code, 'invalid_payload')  // kode bawaan invalid_payload
  assert.equal(clientErrorReply(new Error('db down')), null)  // galat biasa: null
  assert.equal(clientErrorReply('teks'), null)  // bukan Error: null
  assert.equal(clientErrorReply(undefined), null)  // undefined: null
})

let app: FastifyInstance  // app uji
const originalAddApplyJob = queueService.addApplyJob  // simpan fungsi asli
beforeEach(async () => {  // sebelum tiap tes
  app = Fastify()  // app baru
  app.addHook('preHandler', async (req) => {  // hook auth palsu
    ;(req as any).user = { id: 'u1' }  // pengguna login
  })
  await app.register(queueRoutes, { prefix: '/api/queue' })  // pasang rute antrean
})
afterEach(async () => {  // sesudah tiap tes
  queueService.addApplyJob = originalAddApplyJob  // pulihkan fungsi asli
  await app.close()  // tutup app
})

// Kasus: POST /api/queue/apply: InvalidPayloadError dijawab 400 beserta code, bukan 500.
test('POST /api/queue/apply: InvalidPayloadError dijawab 400 beserta code, bukan 500', async () => {
  queueService.addApplyJob = async () => {  // layanan melempar galat payload
    throw new InvalidPayloadError('apply_email tidak sah', 'invalid_apply_email')
  }
  const res = await app.inject({ method: 'POST', url: '/api/queue/apply', payload: { job_id: 'j1' } })  // panggil rute
  assert.equal(res.statusCode, 400)  // 400
  assert.deepEqual(res.json(), { error: 'apply_email tidak sah', code: 'invalid_apply_email' })  // badan berisi pesan dan kode
})

// Kasus statis: rute POST /api/automation/queue memakai clientErrorReply, jadi galat 400 dan 403 sampai ke klien (tes yang membaca source sebagai teks).
test('rute POST /api/automation/queue memakai clientErrorReply, jadi galat 400 dan 403 sampai ke klien (tes statis pada teks kode)', () => {
  // automation.ts imports the Supabase client from api/index.ts, which starts the whole server, so the route
  // cannot be loaded in a unit test; its error mapping is checked in the source text instead.
  const src = readFileSync(new URL('../api/routes/automation.ts', import.meta.url), 'utf8')  // baca teks kode rute
  const handler = src.slice(src.indexOf("app.post('/queue'"))  // ambil bagian handler antrean
  // Rute memakai batas pengguna addUserJob (daftar izin job_type, prioritas dari server), bukan addGenericJob.
  assert.match(handler, /addUserJob\(userId, job_type, payload\)/)  // memakai batas pengguna addUserJob
  assert.match(handler, /clientErrorReply\(error\)/)  // memakai clientErrorReply
  assert.match(handler, /reply\.status\(clientError\.statusCode\)\.send\(clientError\.body\)/)  // meneruskan status dan badan ke klien
})
