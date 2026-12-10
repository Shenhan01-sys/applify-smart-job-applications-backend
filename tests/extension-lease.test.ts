// Tes integrasi untuk lease (sewa tugas) antrean ekstensi: route /api/extension/jobs/claim, heartbeat, release, dan report-run (api/routes/extension) dengan tabel automation_queue.
// Konsep: saat ekstensi mengklaim tugas, ia mendapat lease_id acak. Pemilik lama yang ketinggalan tidak boleh mengubah baris yang sudah diklaim ulang (409 lease_lost). Ekstensi lama tanpa lease_id tetap diterima, dan sebelum migrasi kolom tetap bisa jalan.
// Jam dipalsukan dengan objek clock yang bisa digeser; database dengan makeExtensionTestDb. Padanan Laravel: feature test pessimistic lock dan Carbon::setTestNow. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { EXTENSION_LEASE_STALE_MS } from '../services/extension-queue.js'  // Impor EXTENSION_LEASE_STALE_MS dari ../services/extension-queue.js
import { parseLeaseId } from '../services/extension-lease.js'  // Impor parseLeaseId dari ../services/extension-lease.js
import { buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID dari ./extension-test-db.js

/**
 * Kepemilikan lease antrean extension_apply: claim -> lease_id (claimed_by), heartbeat/release/report-run
 * menolak pemilik lama sesudah reklamasi. Sebelum migrasi (kolom claimed_by belum ada) pemeriksaan dilewati.
 */

const NOW = new Date('2026-11-24T12:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-25T12:00:00Z'  // Konstanta data uji FUTURE
const JOB_ID = '22222222-2222-4222-8222-222222222201'  // Konstanta data uji JOB_ID
const APPROVAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL_ID
const APPROVAL_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'  // Konstanta data uji APPROVAL_2
const Q1 = 'aaaaaaaa-1111-4111-8111-111111111111'  // Konstanta data uji Q1
const Q2 = 'bbbbbbbb-2222-4222-8222-222222222222'  // Konstanta data uji Q2
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/  // Pola UUID

const pendingRow = (id = Q1, approval = APPROVAL_ID) => ({  // Pembuat baris antrean pending uji
  id,
  user_id: USER_ID,
  job_type: 'extension_apply',
  status: 'pending',
  priority: 0,
  retry_count: 0,
  max_retries: 3,
  scheduled_at: '2026-11-24T11:59:00Z',
  payload: { job_id: JOB_ID, approval_request_id: approval, approved: true },
})

function seed(rows: any[], options: Parameters<typeof makeExtensionTestDb>[1] = {}) {  // Mengisi database palsu dengan baris antrean
  return makeExtensionTestDb(
    {
      jobs: [{ id: JOB_ID, title: 'Backend Engineer', company: 'Acme ID', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/96011760', description: '' }],
      approval_requests: [
        { id: APPROVAL_ID, user_id: USER_ID, job_id: JOB_ID, application_id: 'app-1', status: 'approved', apply_channel: 'extension', expires_at: FUTURE },
        { id: APPROVAL_2, user_id: USER_ID, job_id: JOB_ID, application_id: 'app-2', status: 'approved', apply_channel: 'extension', expires_at: FUTURE },
      ],
      automation_queue: rows,
    },
    options
  )
}

// Menyiapkan database, jam palsu, aplikasi ekstensi, dan pemanggil
async function setup(rows: any[], options: Parameters<typeof makeExtensionTestDb>[1] = {}) {
  const store = seed(rows, options)  // Siapkan database palsu di memori
  const clock = { ms: NOW.getTime() }  // Jam palsu yang bisa digeser
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => clock.ms })  // Aplikasi ekstensi uji
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()  // Token ekstensi
  const auth = { authorization: `Bearer ${token}` }  // Header otorisasi
  const post = (url: string, payload?: unknown) => app.inject({ method: 'POST', url: `/api/extension${url}`, headers: auth, payload: payload as any })  // Pembantu: POST ke rute ekstensi
  return { store, clock, post }
}

const report = (post: any, extra: Record<string, unknown>) =>  // Pembantu: kirim report-run
  post('/report-run', {
    approvalId: APPROVAL_ID,
    jobId: JOB_ID,
    queueJobId: Q1,
    pageUrl: 'https://id.jobstreet.com/id/job/96011760/apply',
    outcome: 'ready',
    filledCount: 3,
    ...extra,
  })

// Tes: parseLeaseId untuk tidak ada, rusak, dan sah
test('parseLeaseId: tidak ada, rusak, sah', () => {
  assert.deepEqual(parseLeaseId(undefined), { kind: 'absent' })  // Cek: parseLeaseId(undefined) berisi sama persis dengan { kind: 'absent' }
  assert.deepEqual(parseLeaseId(null), { kind: 'absent' })  // Cek: parseLeaseId(null) berisi sama persis dengan { kind: 'absent' }
  assert.deepEqual(parseLeaseId(''), { kind: 'absent' })  // Cek: parseLeaseId('') berisi sama persis dengan { kind: 'absent' }
  assert.deepEqual(parseLeaseId(42), { kind: 'invalid' })  // Cek: parseLeaseId(42) berisi sama persis dengan { kind: 'invalid' }
  assert.deepEqual(parseLeaseId('bukan-uuid'), { kind: 'invalid' })  // Cek: parseLeaseId('bukan-uuid') berisi sama persis dengan { kind: 'invalid' }
  assert.deepEqual(parseLeaseId('AAAAAAAA-1111-4111-8111-111111111111'), { kind: 'present', leaseId: 'aaaaaaaa-1111-4111-8111-111111111111' })
})

// Tes: claim mengembalikan lease_id (UUID acak) yang tersimpan di claimed_by; tiap klaim lease baru
test('claim: job memuat lease_id (UUID acak) yang tersimpan di claimed_by; tiap klaim lease baru', async () => {
  const { store, clock, post } = await setup([pendingRow()])  // Siapkan
  const c1 = await post('/jobs/claim', { claimer: 'ext-a' })  // Klaim pertama
  assert.equal(c1.statusCode, 200)  // Cek: c1.statusCode sama dengan 200
  const lease1 = c1.json().job.lease_id  // Lease pertama
  assert.match(lease1, UUID_RE)  // Cek: lease1 cocok dengan pola UUID_RE
  assert.equal(store.tables.automation_queue[0].claimed_by, lease1)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan lease1

  // Reklamasi sesudah heartbeat putus > 5 menit: lease baru, lease lama tak berlaku.
  clock.ms += EXTENSION_LEASE_STALE_MS + 1000
  const c2 = await post('/jobs/claim')  // Klaim kedua
  assert.equal(c2.statusCode, 200)  // Cek: c2.statusCode sama dengan 200
  const lease2 = c2.json().job.lease_id  // Lease kedua
  assert.match(lease2, UUID_RE)  // Cek: lease2 cocok dengan pola UUID_RE
  assert.notEqual(lease2, lease1)  // Cek: lease2 tidak sama dengan lease1
  assert.equal(store.tables.automation_queue[0].claimed_by, lease2)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan lease2
})

// Tes: heartbeat dengan lease benar 200; lease pemilik lama 409 lease_lost; tanpa lease_id diterima
test('heartbeat: lease benar 200, lease pemilik lama 409 lease_lost, tanpa lease_id (ekstensi lama) 200, lease rusak 400', async () => {
  const { clock, post } = await setup([pendingRow()])  // Siapkan
  const leaseA = (await post('/jobs/claim')).json().job.lease_id  // Lease A

  assert.equal((await post(`/jobs/${Q1}/heartbeat`, { lease_id: leaseA })).statusCode, 200)  // Cek: (await post(`/jobs/${Q1}/heartbeat`, { lease_id: leaseA })).statusCode sama dengan 200
  assert.equal((await post(`/jobs/${Q1}/heartbeat`)).statusCode, 200, 'tanpa lease_id tetap diterima')  // Cek: (await post(`/jobs/${Q1}/heartbeat`)).statusCode sama dengan 200 (tanpa lease_id tetap diterima)
  assert.equal((await post(`/jobs/${Q1}/heartbeat`, { lease_id: 'bukan-uuid' })).statusCode, 400)

  clock.ms += EXTENSION_LEASE_STALE_MS + 1000
  const leaseB = (await post('/jobs/claim')).json().job.lease_id  // Lease B (klaim ulang)
  assert.notEqual(leaseA, leaseB)  // Cek: leaseA tidak sama dengan leaseB

  const stale = await post(`/jobs/${Q1}/heartbeat`, { lease_id: leaseA })  // Heartbeat lease lama
  assert.equal(stale.statusCode, 409)  // Cek: stale.statusCode sama dengan 409
  assert.equal(stale.json().error, 'Tugas ini sudah direklaim ekstensi lain')  // Cek: stale.json().error sama dengan 'Tugas ini sudah direklaim ekstensi lain'
  assert.equal(stale.json().code, 'lease_lost')  // Cek: stale.json().code sama dengan 'lease_lost'
  assert.equal((await post(`/jobs/${Q1}/heartbeat`, { lease_id: leaseB })).statusCode, 200)  // Cek: (await post(`/jobs/${Q1}/heartbeat`, { lease_id: leaseB })).statusCode sama dengan 200
})

// Tes: release oleh pemilik lama ditolak 409 lease_lost dan baris tidak berubah; pemilik sah melepas
test('release: pemilik lama ditolak 409 lease_lost dan baris tidak berubah; pemilik sah melepas dan claimed_by dikosongkan', async () => {
  const { store, clock, post } = await setup([pendingRow()])  // Siapkan
  const leaseA = (await post('/jobs/claim')).json().job.lease_id  // Lease A
  clock.ms += EXTENSION_LEASE_STALE_MS + 1000
  const leaseB = (await post('/jobs/claim')).json().job.lease_id  // Lease B
  const before = { ...store.tables.automation_queue[0] }  // Salinan baris sebelum

  const lost = await post(`/jobs/${Q1}/release`, { lease_id: leaseA, error: 'tab ditutup', delaySeconds: 0 })  // Release dengan lease lama
  assert.equal(lost.statusCode, 409)  // Cek: lost.statusCode sama dengan 409
  assert.equal(lost.json().code, 'lease_lost')  // Cek: lost.json().code sama dengan 'lease_lost'
  assert.equal(store.tables.automation_queue[0].status, 'processing')  // Cek: store.tables.automation_queue[0].status sama dengan 'processing'
  assert.equal(store.tables.automation_queue[0].retry_count, before.retry_count)  // Cek: store.tables.automation_queue[0].retry_count sama dengan before.retry_count
  assert.equal(store.tables.automation_queue[0].claimed_by, leaseB)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan leaseB

  const ok = await post(`/jobs/${Q1}/release`, { lease_id: leaseB, delaySeconds: 0 })  // Release dengan lease sah
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  assert.equal(ok.json().status, 'pending')  // Cek: ok.json().status sama dengan 'pending'
  assert.equal(store.tables.automation_queue[0].claimed_by, null)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan null

  // Lease lama setelah baris dilepas (claimed_by kosong) tidak bisa melepas lagi.
  const again = await post(`/jobs/${Q1}/release`, { lease_id: leaseB, delaySeconds: 0 })
  assert.equal(again.statusCode, 409)  // Cek: again.statusCode sama dengan 409
  assert.equal(again.json().code, 'lease_lost')  // Cek: again.json().code sama dengan 'lease_lost'
})

// Tes: release tanpa lease_id (ekstensi lama) diterima
test('release tanpa lease_id (ekstensi lama): diterima', async () => {
  const { store, post } = await setup([pendingRow()])  // Siapkan
  await post('/jobs/claim')  // Klaim
  const res = await post(`/jobs/${Q1}/release`, { delaySeconds: 0 })  // Release
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'pending')  // Cek: store.tables.automation_queue[0].status sama dengan 'pending'
})

// Tes: report-run dengan lease pemilik lama tidak menyentuh baris; lease sah menuntaskan
test('report-run: lease pemilik lama tidak menyentuh baris, lease sah menuntaskan', async () => {
  const { store, clock, post } = await setup([pendingRow()])  // Siapkan
  const leaseA = (await post('/jobs/claim')).json().job.lease_id  // Lease A
  clock.ms += EXTENSION_LEASE_STALE_MS + 1000
  const leaseB = (await post('/jobs/claim')).json().job.lease_id  // Lease B

  const stale = await report(post, { lease_id: leaseA })  // Laporan lease lama
  assert.equal(stale.statusCode, 200, 'log hasil tetap tersimpan')  // Cek: stale.statusCode sama dengan 200 (log hasil tetap tersimpan)
  assert.equal(store.tables.application_logs.length, 1)  // Cek: store.tables.application_logs.length sama dengan 1
  assert.equal(store.tables.automation_queue[0].status, 'processing', 'baris milik pemilik baru tidak disentuh')  // Cek: store.tables.automation_queue[0].status sama dengan 'processing' (baris milik pemilik baru tidak disentuh)
  assert.equal(store.tables.automation_queue[0].claimed_by, leaseB)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan leaseB

  const ok = await report(post, { lease_id: leaseB })  // Laporan lease sah
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'completed')  // Cek: store.tables.automation_queue[0].status sama dengan 'completed'
  assert.equal(store.tables.automation_queue[0].claimed_by, null)  // Cek: store.tables.automation_queue[0].claimed_by sama dengan null
})

// Tes: report-run tanpa lease_id (ekstensi lama) tetap menuntaskan baris
test('report-run tanpa lease_id (ekstensi lama): tetap menuntaskan baris', async () => {
  const { store, post } = await setup([pendingRow()])  // Siapkan
  await post('/jobs/claim')  // Klaim
  const res = await report(post, {})  // Laporan
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'completed')  // Cek: store.tables.automation_queue[0].status sama dengan 'completed'
})

// Tes: queueJobId milik persetujuan lain atau baris yang sudah selesai tidak disentuh
test('report-run: queueJobId milik persetujuan lain atau baris yang sudah selesai tidak disentuh', async () => {
  const { store, post } = await setup([  // Siapkan
    pendingRow(Q1, APPROVAL_ID),
    { ...pendingRow(Q2, APPROVAL_2), status: 'failed', error_message: 'sudah gagal' },
  ])
  // Laporan untuk APPROVAL_ID tetapi menunjuk queueJobId milik APPROVAL_2: tidak boleh menyentuh baris Q2.
  const mismatch = await report(post, { queueJobId: Q2 })
  assert.equal(mismatch.statusCode, 200)  // Cek: mismatch.statusCode sama dengan 200
  const q2 = store.tables.automation_queue.find((r: any) => r.id === Q2)  // Baris Q2
  assert.equal(q2.status, 'failed')  // Cek: q2.status sama dengan 'failed'
  assert.equal(q2.error_message, 'sudah gagal')  // Cek: q2.error_message sama dengan 'sudah gagal'

  // Baris aktif tetapi milik persetujuan lain: tetap tidak disentuh.
  q2.status = 'processing'
  const mismatchActive = await report(post, { queueJobId: Q2 })  // Laporan dengan queueJobId tidak cocok
  assert.equal(mismatchActive.statusCode, 200)  // Cek: mismatchActive.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue.find((r: any) => r.id === Q2).status, 'processing')

  // Baris sudah completed: laporan susulan tidak membukanya kembali atau mengubah completed_at.
  store.tables.automation_queue[0].status = 'completed'
  store.tables.automation_queue[0].completed_at = '2026-11-24T11:00:00Z'
  const late = await report(post, { outcome: 'awaiting_login', queueJobId: Q1 })  // Laporan terlambat
  assert.equal(late.statusCode, 200)  // Cek: late.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'completed')  // Cek: store.tables.automation_queue[0].status sama dengan 'completed'
  assert.equal(store.tables.automation_queue[0].completed_at, '2026-11-24T11:00:00Z')  // Cek: store.tables.automation_queue[0].completed_at sama dengan '2026-11-24T11:00:00Z'
})

// Tes: baris milik pengguna lain tidak pernah disentuh
test('report-run: baris milik pengguna lain tidak pernah disentuh', async () => {
  const foreign = { ...pendingRow(Q2), user_id: OTHER_USER_ID, status: 'processing', claimed_by: 'lease-lain' }  // Baris pengguna lain yang sedang diproses
  const { store, post } = await setup([pendingRow(), foreign])  // Siapkan
  const res = await report(post, { queueJobId: Q2 })  // Laporan
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  const row = store.tables.automation_queue.find((r: any) => r.id === Q2)  // Baris Q2
  assert.equal(row.status, 'processing')  // Cek: row.status sama dengan 'processing'
  assert.equal(row.claimed_by, 'lease-lain')  // Cek: row.claimed_by sama dengan 'lease-lain'
})

// Tes: sebelum migrasi (kolom claimed_by dan heartbeat_at belum ada) lease_id tetap dikirim
test('sebelum migrasi (kolom claimed_by dan heartbeat_at belum ada): lease_id tetap dikirim, pemeriksaan dilewati', async () => {
  const { store, clock, post } = await setup([pendingRow()], { missingColumns: { automation_queue: ['claimed_by', 'heartbeat_at'] } })  // Siapkan dengan kolom yang hilang
  const claim = await post('/jobs/claim')  // Klaim
  assert.equal(claim.statusCode, 200)  // Cek: claim.statusCode sama dengan 200
  const lease = claim.json().job.lease_id  // Lease
  assert.match(lease, UUID_RE)  // Cek: lease cocok dengan pola UUID_RE
  assert.equal('claimed_by' in store.tables.automation_queue[0], false)  // Cek: 'claimed_by' in store.tables.automation_queue[0] sama dengan false

  // Lease apa pun lolos karena tak ada yang disimpan.
  assert.equal((await post(`/jobs/${Q1}/heartbeat`, { lease_id: lease })).statusCode, 200)
  assert.equal((await post(`/jobs/${Q1}/heartbeat`, { lease_id: 'bbbbbbbb-1111-4111-8111-111111111111' })).statusCode, 200)
  clock.ms += 1000
  const rep = await report(post, { lease_id: 'bbbbbbbb-1111-4111-8111-111111111111' })  // Laporan
  assert.equal(rep.statusCode, 200)  // Cek: rep.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'completed')  // Cek: store.tables.automation_queue[0].status sama dengan 'completed'
})

// Tes: sebelum migrasi release memakai lease apa pun dan berhasil
test('sebelum migrasi: release memakai lease apa pun dan berhasil', async () => {
  const { store, post } = await setup([pendingRow()], { missingColumns: { automation_queue: ['claimed_by', 'heartbeat_at'] } })  // Siapkan dengan kolom yang hilang
  const lease = (await post('/jobs/claim')).json().job.lease_id  // Lease
  const res = await post(`/jobs/${Q1}/release`, { lease_id: lease, delaySeconds: 0 })  // Release
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'pending')  // Cek: store.tables.automation_queue[0].status sama dengan 'pending'
})
