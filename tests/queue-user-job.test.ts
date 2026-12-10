// Tes unit untuk services/queue.service.ts (addUserJob, addGenericJob) dan pembacaan teks api/routes/automation.ts: batas jenis tugas antrean dari klien.
// Jenis: unit dengan FakeDb; satu tes membaca source rute sebagai teks. Jalankan: npx tsx --test tests/queue-user-job.test.ts
// Padanan Laravel: tes dispatcher job dengan whitelist jenis job dan prioritas yang diputuskan server (Queue::fake).
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca source rute sebagai teks
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { QueueService, USER_JOB_PRIORITY } from '../services/queue.service.ts'  // layanan antrean dan tabel prioritas bawaan server
import { ApprovalRequiredError, clientErrorReply, InvalidPayloadError } from '../services/queue-guard.ts'  // galat khusus: butuh persetujuan, payload tidak valid, dan pemetaan ke balasan HTTP

/**
 * Temuan audit 2026-11-25: POST /api/automation/queue membiarkan pengguna memilih `priority` dan job_type apa
 * saja, termasuk company_insight {all: true} (job global yang mahal). Batas pengguna ada di
 * QueueService.addUserJob; addGenericJob tetap terbuka untuk pemanggil internal.
 */

const future = '2999-01-01T00:00:00.000Z'  // tanggal kedaluwarsa jauh di depan
const approval = { id: 'a1', user_id: 'u1', job_id: 'j1', application_id: 'app1', status: 'approved', expires_at: future, resume_url: 'https://storage.test/cv.pdf' }  // persetujuan approved milik u1

// Perilaku: jenis tugas yang diizinkan diterima; prioritas 999 dari klien diabaikan, server memakai prioritas bawaan.
test('addUserJob: job type yang diizinkan diterima dan prioritas 999 dari klien diabaikan (server memakai 0)', async () => {
  const db = new FakeDb()
  const svc = new QueueService(db as any)
  const row = await svc.addUserJob('u1', 'search', { keywords: 'data analyst' }, 999)  // klien mencoba prioritas 999
  assert.ok(row)  // baris terbentuk
  const rows = db.rows('automation_queue')
  assert.equal(rows.length, 1)  // satu baris antrean
  assert.equal(rows[0].priority, USER_JOB_PRIORITY.search)  // prioritas = nilai bawaan jenis search
  assert.equal(rows[0].priority, 0)  // yaitu 0
  assert.equal(rows[0].job_type, 'search')  // jenis tugas search
  assert.equal(rows[0].user_id, 'u1')  // milik u1
  assert.equal(rows[0].status, 'pending')  // status awal pending
})

// Perilaku: prioritas negatif atau bukan angka juga diabaikan.
test('addUserJob: prioritas negatif atau bukan angka dari klien juga diabaikan', async () => {
  const db = new FakeDb()
  const svc = new QueueService(db as any)
  await svc.addUserJob('u1', 'apply', { job_id: 'j1' }, -50)  // prioritas -50
  await svc.addUserJob('u1', 'apply', { job_id: 'j2' }, 'tinggi')  // prioritas teks
  assert.deepEqual(db.rows('automation_queue').map((r) => r.priority), [0, 0])  // dua-duanya 0
})

// Perilaku: setiap jenis tugas di daftar izin memakai prioritas bawaan server.
test('addUserJob: setiap job type di daftar izin memakai prioritas bawaan server', async () => {
  assert.deepEqual(Object.keys(USER_JOB_PRIORITY).sort(), ['apply', 'email_apply', 'search'])  // daftar izin: apply, email_apply, search
  const db = new FakeDb({ approval_requests: [approval] })
  const svc = new QueueService(db as any)
  await svc.addUserJob('u1', 'search', { keywords: 'x' }, 999)  // search
  await svc.addUserJob('u1', 'apply', { job_id: 'j1' }, 999)  // apply
  await svc.addUserJob('u1', 'email_apply', { approval_request_id: 'a1', apply_email: 'hrd@contoh.test' }, 999)  // email_apply dengan persetujuan
  const rows = db.rows('automation_queue')
  assert.deepEqual(rows.map((r) => r.job_type), ['search', 'apply', 'email_apply'])  // urutan sesuai masuk
  for (const r of rows) assert.equal(r.priority, USER_JOB_PRIORITY[r.job_type as keyof typeof USER_JOB_PRIORITY])  // tiap baris memakai prioritas bawaan jenisnya
})

// Perilaku: jenis tugas di luar daftar izin ditolak 400 tanpa menulis baris.
test('addUserJob: job type di luar daftar izin ditolak 400 tanpa menulis baris', async () => {
  const db = new FakeDb()
  const svc = new QueueService(db as any)
  for (const jobType of ['extension_apply', 'scan_jobs', 'analyze', 'Company_Insight', ' search', 'constructor', '__proto__', '', undefined, null, 7, {}, ['search']]) {  // daftar jenis yang tidak diizinkan (termasuk salah huruf dan spasi)
    await assert.rejects(  // harus ditolak
      svc.addUserJob('u1', jobType, { keywords: 'x' }, 999),
      (err: unknown) => {
        assert.ok(err instanceof InvalidPayloadError, `job_type ${JSON.stringify(jobType)}`)  // galat InvalidPayloadError
        assert.equal(err.statusCode, 400)  // status 400
        assert.equal(err.code, 'job_type_not_allowed')  // kode job_type_not_allowed
        assert.match(err.message, /Jenis pekerjaan tidak diizinkan/)  // pesan berbahasa Indonesia
        return true
      }
    )
  }
  assert.equal(db.rows('automation_queue').length, 0)  // tidak ada baris tertulis
})

// Perilaku: company_insight dengan {all: true} ditolak (job global yang mahal), juga bila prioritas tinggi.
test('addUserJob: company_insight dengan {all: true} ditolak, juga bila disertai prioritas tinggi', async () => {
  const db = new FakeDb()
  const svc = new QueueService(db as any)
  await assert.rejects(svc.addUserJob('u1', 'company_insight', { all: true }, 999), InvalidPayloadError)  // all true ditolak
  await assert.rejects(svc.addUserJob('u1', 'company_insight', { all: 'true' }), InvalidPayloadError)  // all "true" (teks) ditolak
  await assert.rejects(svc.addUserJob('u1', 'company_insight', { jobId: 'j1' }), InvalidPayloadError)  // tanpa all juga ditolak karena jenisnya tidak diizinkan
  assert.equal(db.rows('automation_queue').length, 0)  // tidak ada baris
})

// Perilaku: galat ditolak dipetakan clientErrorReply ke 400 dengan pesan Indonesia.
test('addUserJob: galat ditolak dipetakan clientErrorReply ke 400 dengan pesan Indonesia', async () => {
  const svc = new QueueService(new FakeDb() as any)
  const err = await svc.addUserJob('u1', 'company_insight', { all: true }).catch((e) => e)  // tangkap galatnya
  const reply = clientErrorReply(err)  // petakan ke balasan HTTP
  assert.ok(reply)
  assert.equal(reply.statusCode, 400)  // status 400
  assert.equal(reply.body.code, 'job_type_not_allowed')  // kode galat
  assert.match(reply.body.error, /apply, email_apply, search/)  // pesan menyebut jenis yang diizinkan
})

// Perilaku: guard persetujuan dan penghapusan field approved tetap berlaku untuk jenis yang diizinkan.
test('addUserJob: perilaku job type yang diizinkan tidak berubah (guard persetujuan dan approved tetap berlaku)', async () => {
  const db = new FakeDb({ approval_requests: [approval] })
  const svc = new QueueService(db as any)
  // email_apply tanpa persetujuan sah tetap 403.
  await assert.rejects(svc.addUserJob('u1', 'email_apply', { job_id: 'j1', approved: true }), ApprovalRequiredError)  // email_apply dengan approved:true buatan klien ditolak
  assert.equal(db.rows('automation_queue').length, 0)  // tidak ada baris
  // apply: approved dari klien dibuang.
  await svc.addUserJob('u1', 'apply', { job_id: 'j1', approved: true })  // apply dengan approved:true diterima sebagai isi-formulir
  assert.equal(db.rows('automation_queue').length, 1)
  assert.equal('approved' in db.rows('automation_queue')[0].payload, false)  // field approved dibuang dari payload
  // email_apply dengan persetujuan sah: server menulis approved dan job_id.
  await svc.addUserJob('u1', 'email_apply', { approval_request_id: 'a1', apply_email: 'hrd@contoh.test' })  // email_apply dengan persetujuan sah
  const mail = db.rows('automation_queue')[1]
  assert.equal(mail.payload.approved, true)  // server menulis approved true sendiri
  assert.equal(mail.payload.job_id, 'j1')
  assert.equal(mail.payload.apply_email, 'hrd@contoh.test')
})

// Perilaku: pemanggil internal (sistem) tetap boleh memakai addGenericJob untuk company_insight dan prioritas sendiri.
test('addGenericJob tetap terbuka untuk pemanggil internal (company_insight dan prioritas dari kode sistem)', async () => {
  const db = new FakeDb()
  const svc = new QueueService(db as any)
  await svc.addGenericJob('system', 'company_insight', { all: true }, 5)  // pemanggil internal "system"
  const row = db.rows('automation_queue')[0]
  assert.equal(row.job_type, 'company_insight')  // jenis company_insight
  assert.equal(row.priority, 5)  // prioritas 5 dihormati
  assert.deepEqual(row.payload, { all: true })
})

// Perilaku (pembaca teks): rute memakai addUserJob dan tidak membaca priority dari klien.
test('rute POST /api/automation/queue tidak membaca priority dari klien dan memakai addUserJob (tes statis pada teks kode)', () => {
  // automation.ts mengimpor klien Supabase dari api/index.ts yang menyalakan server, jadi rutenya tidak bisa
  // dimuat di tes unit; isinya diperiksa lewat teks kode, seperti di apply-email.test.ts.
  const src = readFileSync(new URL('../api/routes/automation.ts', import.meta.url), 'utf8')
  const handler = src.slice(src.indexOf("app.post('/queue'"))  // ambil blok handler POST /queue
  assert.match(handler, /queueService\.addUserJob\(userId, job_type, payload\)/)  // memanggil addUserJob
  assert.doesNotMatch(handler, /priority\s*[=,}]/)  // tidak ada penugasan priority
  assert.doesNotMatch(handler, /addGenericJob/)  // tidak memakai addGenericJob
})
