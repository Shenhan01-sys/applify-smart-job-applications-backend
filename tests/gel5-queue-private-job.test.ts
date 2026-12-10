// Berkas tes ini menguji: services/queue-guard.ts (dengan pembantu tes helpers/fakeDb.ts). Isinya 3 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori.
// Jalankan: npx tsx --test tests/gel5-queue-private-job.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts
import { JobNotAccessibleError, clientErrorReply, guardQueuePayload } from '../services/queue-guard.ts'  // Impor JobNotAccessibleError, clientErrorReply, guardQueuePayload dari ../services/queue-guard.ts

// Jalur apply tanpa persetujuan (isi-saja): worker membaca `jobs` lewat service role, jadi `job_id` dari klien
// tidak boleh menunjuk lowongan privat milik pengguna lain (prasyarat DRAFT_2026-11-26_private_offportal_jobs.sql).

// Skenario uji: guardQueuePayload: apply tanpa persetujuan untuk lowongan privat milik orang lain ditolak 404
test('guardQueuePayload: apply tanpa persetujuan untuk lowongan privat milik orang lain ditolak 404', async () => {
  const db = new FakeDb({ jobs: [{ id: 'jp', visibility: 'private', created_by: 'owner' }] })  // Siapkan database palsu di memori
  await assert.rejects(guardQueuePayload(db, 'intruder', 'apply', { job_id: 'jp' }), JobNotAccessibleError)  // Harus ditolak dengan galat yang diharapkan
  const reply = clientErrorReply(new JobNotAccessibleError())  // Panggil clientErrorReply
  assert.equal(reply?.statusCode, 404)  // Cek: reply?.statusCode sama dengan 404
  assert.equal(reply?.body.code, 'job_not_found')  // Cek: reply?.body.code sama dengan 'job_not_found'
})

// Skenario uji: guardQueuePayload: apply tanpa persetujuan untuk lowongan privat milik sendiri dan lowongan publik lolos
test('guardQueuePayload: apply tanpa persetujuan untuk lowongan privat milik sendiri dan lowongan publik lolos', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    jobs: [
      { id: 'jp', visibility: 'private', created_by: 'owner' },
      { id: 'jpub', visibility: 'public', created_by: null },
      { id: 'jold' },
    ],
  })
  assert.equal((await guardQueuePayload(db, 'owner', 'apply', { job_id: 'jp' })).job_id, 'jp')  // Cek: (await guardQueuePayload(db, 'owner', 'apply', { job_id: 'jp' })).job_id sama dengan 'jp'
  assert.equal((await guardQueuePayload(db, 'intruder', 'apply', { job_id: 'jpub' })).job_id, 'jpub')
  // Baris tanpa kolom visibility (basis data pra-migrasi) dianggap publik.
  assert.equal((await guardQueuePayload(db, 'intruder', 'apply', { job_id: 'jold' })).job_id, 'jold')
})

// Skenario uji: guardQueuePayload: apply tanpa job_id atau dengan job_id yang tidak ada tetap lolos (tidak ada yang bocor)
test('guardQueuePayload: apply tanpa job_id atau dengan job_id yang tidak ada tetap lolos (tidak ada yang bocor)', async () => {
  const db = new FakeDb()  // Siapkan database palsu di memori
  assert.deepEqual(await guardQueuePayload(db, 'u1', 'apply', { url: 'https://example.test/job' }), { url: 'https://example.test/job' })
  assert.equal((await guardQueuePayload(db, 'u1', 'apply', { job_id: 'tidak-ada' })).job_id, 'tidak-ada')
})
