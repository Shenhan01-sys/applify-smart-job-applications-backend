// Berkas tes ini menguji: services/extension-sweep.js, services/extension-queue.js. Isinya 14 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori.
// Jalankan: npx tsx --test tests/extension-sweep.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {
  EXHAUSTED_MESSAGE,  // Impor EXHAUSTED_MESSAGE
  EXPIRED_MESSAGE,  // Impor EXPIRED_MESSAGE
  failExtensionQueueRow,  // Impor failExtensionQueueRow
  MISSING_APPROVAL_MESSAGE,  // Impor MISSING_APPROVAL_MESSAGE
  RESOLVED_MESSAGE,  // Impor RESOLVED_MESSAGE
  sweepExtensionJobs,  // Impor sweepExtensionJobs
  sweepExtensionJobsNode,  // Impor sweepExtensionJobsNode
} from '../services/extension-sweep.js'  // Sumber impor: ../services/extension-sweep.js
import { claimNextExtensionJob } from '../services/extension-queue.js'  // Impor claimNextExtensionJob dari ../services/extension-queue.js
import { makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, OTHER_USER_ID, USER_ID dari ./extension-test-db.js

/** Sapuan tugas extension_apply: jatah percobaan habis + heartbeat basi, dan persetujuan tidak berlaku. */

const NOW = new Date('2026-11-24T12:00:00Z')  // Buat objek Date
const FUTURE = '2026-11-25T12:00:00Z'  // Konstanta data uji FUTURE
const PAST = '2026-11-24T11:00:00Z'  // Konstanta data uji PAST
const JOB_ID = '22222222-2222-4222-8222-222222222201'  // Konstanta data uji JOB_ID
const A_OK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'  // Konstanta data uji A_OK
const A_EXPIRED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'  // Konstanta data uji A_EXPIRED
const A_MISSING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'  // Konstanta data uji A_MISSING
const A_OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'  // Konstanta data uji A_OTHER

const row = (id: string, approval: string, over: Record<string, any> = {}) => ({  // Pembantu tes: fungsi row
  id,
  user_id: USER_ID,  // Field user_id pada data uji
  job_type: 'extension_apply',  // Field job_type pada data uji
  status: 'pending',  // Field status pada data uji
  priority: 0,  // Field priority pada data uji
  retry_count: 0,  // Field retry_count pada data uji
  max_retries: 3,  // Field max_retries pada data uji
  scheduled_at: '2026-11-24T11:59:00Z',  // Field scheduled_at pada data uji
  payload: { job_id: JOB_ID, approval_request_id: approval, approved: true },  // Field payload pada data uji
  ...over,
})

const approvals = [
  { id: A_OK, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },  // Baris data uji
  { id: A_EXPIRED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: PAST },  // Baris data uji
  { id: A_OTHER, user_id: OTHER_USER_ID, job_id: JOB_ID, status: 'approved', expires_at: PAST },  // Baris data uji
]

function seed(rows: any[]) {  // Pembantu tes: fungsi seed
  return makeExtensionTestDb({
    jobs: [{ id: JOB_ID, title: 'Backend', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' }],  // Field jobs pada data uji
    approval_requests: approvals.map((a) => ({ ...a })),  // Field approval_requests pada data uji
    automation_queue: rows,  // Field automation_queue pada data uji
  })
}

const byId = (store: any, id: string) => store.tables.automation_queue.find((r: any) => r.id === id)  // Pembantu tes: fungsi byId

// Skenario uji: sapuan: processing basi dengan jatah percobaan habis menjadi failed berpesan jelas
test('sapuan: processing basi dengan jatah percobaan habis menjadi failed berpesan jelas', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-exhausted', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:50:00Z', processed_at: '2026-11-24T11:50:00Z' }),
    row('q-fresh', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:58:00Z' }),
    row('q-retry-left', A_OK, { status: 'processing', retry_count: 1, heartbeat_at: '2026-11-24T11:50:00Z' }),
  ])
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(res.via, 'node')  // Cek: res.via sama dengan 'node'
  assert.equal(res.failed, 1)  // Cek: res.failed sama dengan 1
  assert.equal(byId(store, 'q-exhausted').status, 'failed')  // Cek: byId(store, 'q-exhausted').status sama dengan 'failed'
  assert.equal(byId(store, 'q-exhausted').error_message, EXHAUSTED_MESSAGE)  // Cek: byId(store, 'q-exhausted').error_message sama dengan EXHAUSTED_MESSAGE
  assert.equal(byId(store, 'q-exhausted').completed_at, NOW.toISOString())  // Cek: byId(store, 'q-exhausted').completed_at sama dengan NOW.toISOString()
  assert.equal(byId(store, 'q-fresh').status, 'processing', 'heartbeat segar tidak disapu')  // Cek: byId(store, 'q-fresh').status sama dengan 'processing' (heartbeat segar tidak disapu)
  assert.equal(byId(store, 'q-retry-left').status, 'processing', 'masih punya jatah percobaan: dibiarkan agar direklaim')  // Cek: byId(store, 'q-retry-left').status sama dengan 'processing' (masih punya jatah percobaan: dibiarkan agar direklaim)
})

// Skenario uji: sapuan: persetujuan kedaluwarsa atau hilang membuat baris pending/processing menjadi failed
test('sapuan: persetujuan kedaluwarsa atau hilang membuat baris pending/processing menjadi failed', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-expired-pending', A_EXPIRED),
    row('q-expired-processing', A_EXPIRED, { status: 'processing', heartbeat_at: '2026-11-24T11:59:30Z' }),
    row('q-missing', A_MISSING),
    row('q-ok', A_OK),
  ])
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(res.failed, 3)  // Cek: res.failed sama dengan 3
  for (const id of ['q-expired-pending', 'q-expired-processing', 'q-missing']) {  // Ulangi untuk tiap data uji
    assert.equal(byId(store, id).status, 'failed', id)  // Cek: byId(store, id).status sama dengan 'failed'
    assert.equal(byId(store, id).error_message, EXPIRED_MESSAGE, id)  // Cek: byId(store, id).error_message sama dengan EXPIRED_MESSAGE
  }
  assert.equal(byId(store, 'q-ok').status, 'pending')  // Cek: byId(store, 'q-ok').status sama dengan 'pending'
})

// Skenario uji: sapuan: persetujuan yang tidak lagi approved (mis. rejected atau expired) ikut gagal
test('sapuan: persetujuan yang tidak lagi approved (mis. rejected atau expired) ikut gagal', async () => {
  const store = seed([row('q1', A_OK)])  // Siapkan database palsu di memori
  store.tables.approval_requests.find((a: any) => a.id === A_OK).status = 'expired'
  assert.equal((await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })).failed, 1)  // Cek: (await sweepExtensionJobs(store.db, { userId: USER_ID, now: NOW })).failed sama dengan 1
  assert.equal(byId(store, 'q1').status, 'failed')  // Cek: byId(store, 'q1').status sama dengan 'failed'
})

// Skenario uji: sapuan per pengguna tidak menyentuh baris pengguna lain; tanpa userId menyapu semua
test('sapuan per pengguna tidak menyentuh baris pengguna lain; tanpa userId menyapu semua', async () => {
  const mine = row('q-mine', A_EXPIRED)  // Panggil row
  const theirs = row('q-theirs', A_OTHER, { user_id: OTHER_USER_ID })  // Panggil row
  const store = seed([mine, theirs])  // Siapkan database palsu di memori
  const scoped = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(scoped.failed, 1)  // Cek: scoped.failed sama dengan 1
  assert.equal(byId(store, 'q-theirs').status, 'pending')  // Cek: byId(store, 'q-theirs').status sama dengan 'pending'

  const all = await sweepExtensionJobs(store.db as any, { now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(all.failed, 1)  // Cek: all.failed sama dengan 1
  assert.equal(byId(store, 'q-theirs').status, 'failed')  // Cek: byId(store, 'q-theirs').status sama dengan 'failed'
})

// Skenario uji: sapuan: baris completed/failed tidak disentuh dan sapuan kedua tidak menghitung ulang
test('sapuan: baris completed/failed tidak disentuh dan sapuan kedua tidak menghitung ulang', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-done', A_EXPIRED, { status: 'completed', completed_at: '2026-11-24T10:00:00Z' }),
    row('q-pending', A_EXPIRED),
  ])
  assert.equal((await sweepExtensionJobsNode(store.db as any, { userId: USER_ID, now: NOW })), 1)  // Cek: (await sweepExtensionJobsNode(store.db, { userId: USER_ID, now: NOW })) sama dengan 1
  assert.equal(byId(store, 'q-done').status, 'completed')  // Cek: byId(store, 'q-done').status sama dengan 'completed'
  assert.equal((await sweepExtensionJobsNode(store.db as any, { userId: USER_ID, now: NOW })), 0)  // Cek: (await sweepExtensionJobsNode(store.db, { userId: USER_ID, now: NOW })) sama dengan 0
})

// Skenario uji: Node melengkapi RPC lama dan tidak menghitung ulang baris yang sudah disapu
test('BL-008: Node melengkapi RPC lama dan tidak menghitung ulang baris yang sudah disapu', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-expired', A_EXPIRED),
    row('q-old', A_OK, { scheduled_at: '2026-11-24T11:50:00Z', error_message: 'Gagal membuka tab.' }),
    row('q-fresh', A_OK),
  ])
  const calls: Array<{ name: string; args: any }> = []
  const db: any = {
    from: (t: string) => store.db.from(t),  // Field from pada data uji
    rpc: async (name: string, args: any) => {
      calls.push({ name, args })
      byId(store, 'q-expired').status = 'failed'
      return { data: 1, error: null }
    },
  }
  const res = await sweepExtensionJobs(db, { userId: USER_ID, now: NOW, staleAfterMs: 300_000 })  // Panggil sweepExtensionJobs
  assert.deepEqual(res, { failed: 2, via: 'rpc' })  // Cek: res berisi sama persis dengan { failed: 2, via: 'rpc' }
  assert.deepEqual(calls, [{ name: 'sweep_extension_apply_jobs', args: { p_user_id: USER_ID, p_stale_after_seconds: 300 } }])
  assert.equal(byId(store, 'q-expired').status, 'failed')  // Cek: byId(store, 'q-expired').status sama dengan 'failed'
  assert.match(byId(store, 'q-old').error_message, /Gagal membuka tab\./)  // Cek: byId(store, 'q-old').error_message cocok dengan pola /Gagal membuka tab\./
  assert.equal(byId(store, 'q-fresh').status, 'pending')  // Cek: byId(store, 'q-fresh').status sama dengan 'pending'
})

// Skenario uji: sapuan: galat RPC selain "fungsi belum ada" dilempar, bukan ditelan
test('sapuan: galat RPC selain "fungsi belum ada" dilempar, bukan ditelan', async () => {
  const db: any = { from: () => { throw new Error('tidak boleh dipakai') }, rpc: async () => ({ data: null, error: { code: '42501', message: 'permission denied' } }) }
  await assert.rejects(sweepExtensionJobs(db, { userId: USER_ID, now: NOW }), /sweep rpc failed/)  // Harus ditolak dengan galat yang diharapkan
})

// Skenario uji: klaim menyapu tugas pengguna lebih dulu: baris persetujuan kedaluwarsa gagal, baris sehat diklaim
test('klaim menyapu tugas pengguna lebih dulu: baris persetujuan kedaluwarsa gagal, baris sehat diklaim', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-expired', A_EXPIRED, { scheduled_at: '2026-11-24T11:00:00Z' }),
    row('q-ok', A_OK),
  ])
  const job = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })  // Panggil claimNextExtensionJob
  assert.equal(job?.queueJobId, 'q-ok')  // Cek: job?.queueJobId sama dengan 'q-ok'
  assert.equal(byId(store, 'q-expired').status, 'failed')  // Cek: byId(store, 'q-expired').status sama dengan 'failed'
  assert.equal(byId(store, 'q-expired').error_message, EXPIRED_MESSAGE)  // Cek: byId(store, 'q-expired').error_message sama dengan EXPIRED_MESSAGE
})

// Skenario uji: klaim: baris processing basi dengan jatah habis menjadi failed (tidak diklaim ulang tanpa akhir)
test('klaim: baris processing basi dengan jatah habis menjadi failed (tidak diklaim ulang tanpa akhir)', async () => {
  const store = seed([row('q-stuck', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:40:00Z' })])  // Siapkan database palsu di memori
  const job = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })  // Panggil claimNextExtensionJob
  assert.equal(job, null)  // Cek: job sama dengan null
  assert.equal(byId(store, 'q-stuck').status, 'failed')  // Cek: byId(store, 'q-stuck').status sama dengan 'failed'
  assert.equal(byId(store, 'q-stuck').error_message, EXHAUSTED_MESSAGE)  // Cek: byId(store, 'q-stuck').error_message sama dengan EXHAUSTED_MESSAGE
})

// ---- BL-008: tugas extension_apply berstatus pending yang nyasar & skema production tanpa updated_at ----

// Skenario uji: sapuan: skema production tanpa kolom updated_at di automation_queue tetap menyapu baris basi
test('BL-008 sapuan: skema production tanpa kolom updated_at di automation_queue tetap menyapu baris basi', async () => {
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    {
      jobs: [{ id: JOB_ID, title: 'Backend', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' }],  // Field jobs pada data uji
      approval_requests: approvals.map((a) => ({ ...a })),  // Field approval_requests pada data uji
      automation_queue: [
        row('q-prod-stuck', A_OK, {
          status: 'pending',  // Field status pada data uji
          retry_count: 0,  // Field retry_count pada data uji
          max_retries: 3,
          error_message: 'Gagal membuka tab.',
          created_at: '2026-11-24T11:40:00Z',
          scheduled_at: '2026-11-24T11:40:30Z',
          processed_at: null,
          heartbeat_at: null,
          claimed_by: null,
        }),
        row('q-prod-expired', A_EXPIRED, {
          status: 'pending',
          retry_count: 0,
          max_retries: 3,
          created_at: '2026-11-24T11:40:00Z',
          scheduled_at: '2026-11-24T11:40:30Z',
        }),
      ],
    },
    { missingColumns: { automation_queue: ['updated_at'] } }  // Baris data uji
  )
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(res.via, 'node')  // Cek: res.via sama dengan 'node'
  assert.equal(res.failed, 2)  // Cek: res.failed sama dengan 2
  assert.equal(byId(store, 'q-prod-stuck').status, 'failed')  // Cek: byId(store, 'q-prod-stuck').status sama dengan 'failed'
  assert.match(byId(store, 'q-prod-stuck').error_message, /Gagal membuka tab\./)  // Cek: byId(store, 'q-prod-stuck').error_message cocok dengan pola /Gagal membuka tab\./
  assert.equal('updated_at' in byId(store, 'q-prod-stuck'), false)  // Cek: 'updated_at' in byId(store, 'q-prod-stuck') sama dengan false
  assert.equal(byId(store, 'q-prod-expired').status, 'failed')  // Cek: byId(store, 'q-prod-expired').status sama dengan 'failed'
  assert.equal(byId(store, 'q-prod-expired').error_message, EXPIRED_MESSAGE)  // Cek: byId(store, 'q-prod-expired').error_message sama dengan EXPIRED_MESSAGE
})

// Skenario uji: sapuan: pending nyasar dengan galat > 5 menit & pending jatah habis disapu; pending segar/izin/user_stopped dibiarkan
test('BL-008 sapuan: pending nyasar dengan galat > 5 menit & pending jatah habis disapu; pending segar/izin/user_stopped dibiarkan', async () => {
  const store = seed([  // Siapkan database palsu di memori
    // Bentuk nyata produksi (Vault 51 BL-008): pending lama sejak 12.50 dengan "Gagal membuka tab."
    row('q-stray-tab', A_OK, {
      status: 'pending',
      retry_count: 0,
      max_retries: 3,
      error_message: 'Gagal membuka tab.',
      created_at: '2026-11-24T11:50:00Z',
      scheduled_at: '2026-11-24T11:50:30Z',
      processed_at: null,
      heartbeat_at: null,
      claimed_by: null,
    }),
    // Pending yang sudah mencapai batas percobaan (retry_count >= max_retries)
    row('q-pending-exhausted', A_OK, {
      status: 'pending',
      retry_count: 3,
      max_retries: 3,
      error_message: null,
      scheduled_at: '2026-11-24T11:59:50Z',
    }),
    // Pending baru saja dilepas untuk coba lagi 30 detik lagi -> TIDAK boleh disapu
    row('q-fresh-retry', A_OK, {
      status: 'pending',
      retry_count: 1,
      max_retries: 3,
      error_message: 'Gagal membuka tab.',
      created_at: '2026-11-24T11:59:00Z',
      scheduled_at: '2026-11-24T11:59:30Z',
    }),
    // Pending segar tanpa galat (UAT-048: ekstensi putus lalu disambung lagi 10 menit kemudian) -> TIDAK boleh disapu
    row('q-fresh-no-err', A_OK, {
      status: 'pending',
      retry_count: 0,
      max_retries: 3,
      error_message: null,
      created_at: '2026-11-24T11:50:00Z',
      scheduled_at: '2026-11-24T11:50:00Z',
    }),
    // Pending menunggu izin situs -> TIDAK boleh disapu meski jadwal lewat 10 menit
    row('q-perm-wait', A_OK, {
      status: 'pending',
      retry_count: 0,
      max_retries: 3,
      error_message: 'permission_required:dealls.com — Izin situs ATS belum diberikan di ekstensi.',
      scheduled_at: '2026-11-24T11:50:00Z',
    }),
    // Pending dijeda pengguna (15 menit ke depan) -> TIDAK boleh disapu
    row('q-user-stopped', A_OK, {
      status: 'pending',
      retry_count: 0,
      max_retries: 3,
      error_message: 'user_stopped',
      scheduled_at: '2026-11-24T12:15:00Z',
    }),
  ])

  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(res.failed, 2)  // Cek: res.failed sama dengan 2
  assert.equal(byId(store, 'q-stray-tab').status, 'failed')  // Cek: byId(store, 'q-stray-tab').status sama dengan 'failed'
  assert.match(byId(store, 'q-stray-tab').error_message, /Gagal membuka tab\./)  // Cek: byId(store, 'q-stray-tab').error_message cocok dengan pola /Gagal membuka tab\./
  assert.equal(byId(store, 'q-pending-exhausted').status, 'failed')  // Cek: byId(store, 'q-pending-exhausted').status sama dengan 'failed'
  assert.equal(byId(store, 'q-pending-exhausted').error_message, EXHAUSTED_MESSAGE)  // Cek: byId(store, 'q-pending-exhausted').error_message sama dengan EXHAUSTED_MESSAGE

  for (const id of ['q-fresh-retry', 'q-fresh-no-err', 'q-perm-wait', 'q-user-stopped']) {  // Ulangi untuk tiap data uji
    assert.equal(byId(store, id).status, 'pending', `${id} tidak boleh disapu`)  // Cek: byId(store, id).status sama dengan 'pending'
  }
})

// Skenario uji: sapuan: tugas pending untuk persetujuan yang sudah terkirim/ditutup/diklaim atau tanpa approval_id ikut disapu
test('BL-008 sapuan: tugas pending untuk persetujuan yang sudah terkirim/ditutup/diklaim atau tanpa approval_id ikut disapu', async () => {
  const A_SENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11'  // Konstanta data uji A_SENT
  const A_CLOSED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12'  // Konstanta data uji A_CLOSED
  const A_CLAIMED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13'  // Konstanta data uji A_CLAIMED
  const A_ACTIVE_PROC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa14'  // Konstanta data uji A_ACTIVE_PROC
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    {
      approval_requests: [
        { id: A_SENT, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },  // Baris data uji
        { id: A_CLOSED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },  // Baris data uji
        { id: A_CLAIMED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },  // Baris data uji
        { id: A_ACTIVE_PROC, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },  // Baris data uji
      ],
      application_logs: [
        { id: 'l-sent', user_id: USER_ID, action: 'apply', status: 'success', details: { approval_request_id: A_SENT } },  // Baris data uji dengan id l-sent
        { id: 'l-closed', user_id: USER_ID, action: 'apply', status: 'incomplete', details: { approval_request_id: A_CLOSED, reason: 'user_closed' } },  // Baris data uji dengan id l-closed
      ],
      approval_submit_claims: [
        { approval_request_id: A_CLAIMED, user_id: USER_ID, channel: 'extension', created_at: '2026-11-24T11:59:30Z' },  // Baris data uji
        { approval_request_id: A_ACTIVE_PROC, user_id: USER_ID, channel: 'extension', created_at: '2026-11-24T11:59:30Z' },  // Baris data uji
      ],
      automation_queue: [
        row('q-sent', A_SENT),
        row('q-closed', A_CLOSED),
        row('q-claimed-pending', A_CLAIMED),
        row('q-no-approval', '', { payload: { job_id: JOB_ID } }),
        // Baris processing yang sedang aktif dengan klaimnya sendiri tidak boleh disapu hanya karena ada klaim
        row('q-active-proc', A_ACTIVE_PROC, { status: 'processing', heartbeat_at: '2026-11-24T11:59:45Z' }),
      ],
    },
    { missingColumns: { automation_queue: ['updated_at'] } }  // Baris data uji
  )

  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })  // Panggil sweepExtensionJobs
  assert.equal(res.failed, 4)  // Cek: res.failed sama dengan 4
  assert.equal(byId(store, 'q-sent').status, 'failed')  // Cek: byId(store, 'q-sent').status sama dengan 'failed'
  assert.equal(byId(store, 'q-sent').error_message, RESOLVED_MESSAGE)  // Cek: byId(store, 'q-sent').error_message sama dengan RESOLVED_MESSAGE
  assert.equal(byId(store, 'q-closed').status, 'failed')  // Cek: byId(store, 'q-closed').status sama dengan 'failed'
  assert.equal(byId(store, 'q-closed').error_message, RESOLVED_MESSAGE)  // Cek: byId(store, 'q-closed').error_message sama dengan RESOLVED_MESSAGE
  assert.equal(byId(store, 'q-claimed-pending').status, 'failed')  // Cek: byId(store, 'q-claimed-pending').status sama dengan 'failed'
  assert.equal(byId(store, 'q-claimed-pending').error_message, RESOLVED_MESSAGE)  // Cek: byId(store, 'q-claimed-pending').error_message sama dengan RESOLVED_MESSAGE
  assert.equal(byId(store, 'q-no-approval').status, 'failed')  // Cek: byId(store, 'q-no-approval').status sama dengan 'failed'
  assert.equal(byId(store, 'q-no-approval').error_message, MISSING_APPROVAL_MESSAGE)  // Cek: byId(store, 'q-no-approval').error_message sama dengan MISSING_APPROVAL_MESSAGE
  assert.equal(byId(store, 'q-active-proc').status, 'processing', 'ekstensi yang sedang mengirim tidak boleh diputus')  // Cek: byId(store, 'q-active-proc').status sama dengan 'processing' (ekstensi yang sedang mengirim tidak boleh diputus)
})

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
test('BL-008: tugas yang telah berubah sejak dibaca tidak ditimpa oleh sapuan', async () => {
  const pending = row('q-wait', A_OK, { error_message: 'Gagal membuka tab.', scheduled_at: '2026-11-24T11:50:00Z' })  // Panggil row
  const processing = row('q-live', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:50:00Z' })  // Panggil row
  const store = seed([{ ...pending }, { ...processing }])  // Siapkan database palsu di memori
  byId(store, pending.id).error_message = 'user_stopped'
  byId(store, processing.id).heartbeat_at = NOW.toISOString()

  assert.equal(await failExtensionQueueRow(store.db, pending, 'basi', NOW.toISOString()), false)
  assert.equal(await failExtensionQueueRow(store.db, processing, 'basi', NOW.toISOString()), false)
  assert.equal(byId(store, pending.id).status, 'pending')  // Cek: byId(store, pending.id).status sama dengan 'pending'
  assert.equal(byId(store, processing.id).status, 'processing')  // Cek: byId(store, processing.id).status sama dengan 'processing'
})

// Skenario uji: ID persetujuan rusak atau lintas pengguna dipisahkan dari persetujuan yang sah
test('BL-008: ID persetujuan rusak atau lintas pengguna dipisahkan dari persetujuan yang sah', async () => {
  const store = seed([  // Siapkan database palsu di memori
    row('q-healthy', A_OK),
    row('q-invalid', 'not-a-uuid'),
    row('q-foreign', A_OK, { user_id: OTHER_USER_ID }),
  ])
  store.tables.application_logs.push({
    action: 'apply',
    status: 'success',
    user_id: OTHER_USER_ID,
    details: { approval_request_id: A_OK },
  })

  assert.equal(await sweepExtensionJobsNode(store.db, { now: NOW }), 2)  // Cek: await sweepExtensionJobsNode(store.db, { now: NOW }) sama dengan 2
  assert.equal(byId(store, 'q-healthy').status, 'pending')  // Cek: byId(store, 'q-healthy').status sama dengan 'pending'
  assert.equal(byId(store, 'q-invalid').error_message, MISSING_APPROVAL_MESSAGE)  // Cek: byId(store, 'q-invalid').error_message sama dengan MISSING_APPROVAL_MESSAGE
  assert.equal(byId(store, 'q-foreign').status, 'failed')  // Cek: byId(store, 'q-foreign').status sama dengan 'failed'
})
