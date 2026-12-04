import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EXHAUSTED_MESSAGE,
  EXPIRED_MESSAGE,
  failExtensionQueueRow,
  MISSING_APPROVAL_MESSAGE,
  RESOLVED_MESSAGE,
  sweepExtensionJobs,
  sweepExtensionJobsNode,
} from '../services/extension-sweep.js'
import { claimNextExtensionJob } from '../services/extension-queue.js'
import { makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'

/** Sapuan tugas extension_apply: jatah percobaan habis + heartbeat basi, dan persetujuan tidak berlaku. */

const NOW = new Date('2026-11-24T12:00:00Z')
const FUTURE = '2026-11-25T12:00:00Z'
const PAST = '2026-11-24T11:00:00Z'
const JOB_ID = '22222222-2222-4222-8222-222222222201'
const A_OK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const A_EXPIRED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const A_MISSING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const A_OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'

const row = (id: string, approval: string, over: Record<string, any> = {}) => ({
  id,
  user_id: USER_ID,
  job_type: 'extension_apply',
  status: 'pending',
  priority: 0,
  retry_count: 0,
  max_retries: 3,
  scheduled_at: '2026-11-24T11:59:00Z',
  payload: { job_id: JOB_ID, approval_request_id: approval, approved: true },
  ...over,
})

const approvals = [
  { id: A_OK, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },
  { id: A_EXPIRED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: PAST },
  { id: A_OTHER, user_id: OTHER_USER_ID, job_id: JOB_ID, status: 'approved', expires_at: PAST },
]

function seed(rows: any[]) {
  return makeExtensionTestDb({
    jobs: [{ id: JOB_ID, title: 'Backend', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' }],
    approval_requests: approvals.map((a) => ({ ...a })),
    automation_queue: rows,
  })
}

const byId = (store: any, id: string) => store.tables.automation_queue.find((r: any) => r.id === id)

test('sapuan: processing basi dengan jatah percobaan habis menjadi failed berpesan jelas', async () => {
  const store = seed([
    row('q-exhausted', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:50:00Z', processed_at: '2026-11-24T11:50:00Z' }),
    row('q-fresh', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:58:00Z' }),
    row('q-retry-left', A_OK, { status: 'processing', retry_count: 1, heartbeat_at: '2026-11-24T11:50:00Z' }),
  ])
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(res.via, 'node')
  assert.equal(res.failed, 1)
  assert.equal(byId(store, 'q-exhausted').status, 'failed')
  assert.equal(byId(store, 'q-exhausted').error_message, EXHAUSTED_MESSAGE)
  assert.equal(byId(store, 'q-exhausted').completed_at, NOW.toISOString())
  assert.equal(byId(store, 'q-fresh').status, 'processing', 'heartbeat segar tidak disapu')
  assert.equal(byId(store, 'q-retry-left').status, 'processing', 'masih punya jatah percobaan: dibiarkan agar direklaim')
})

test('sapuan: persetujuan kedaluwarsa atau hilang membuat baris pending/processing menjadi failed', async () => {
  const store = seed([
    row('q-expired-pending', A_EXPIRED),
    row('q-expired-processing', A_EXPIRED, { status: 'processing', heartbeat_at: '2026-11-24T11:59:30Z' }),
    row('q-missing', A_MISSING),
    row('q-ok', A_OK),
  ])
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(res.failed, 3)
  for (const id of ['q-expired-pending', 'q-expired-processing', 'q-missing']) {
    assert.equal(byId(store, id).status, 'failed', id)
    assert.equal(byId(store, id).error_message, EXPIRED_MESSAGE, id)
  }
  assert.equal(byId(store, 'q-ok').status, 'pending')
})

test('sapuan: persetujuan yang tidak lagi approved (mis. rejected atau expired) ikut gagal', async () => {
  const store = seed([row('q1', A_OK)])
  store.tables.approval_requests.find((a: any) => a.id === A_OK).status = 'expired'
  assert.equal((await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })).failed, 1)
  assert.equal(byId(store, 'q1').status, 'failed')
})

test('sapuan per pengguna tidak menyentuh baris pengguna lain; tanpa userId menyapu semua', async () => {
  const mine = row('q-mine', A_EXPIRED)
  const theirs = row('q-theirs', A_OTHER, { user_id: OTHER_USER_ID })
  const store = seed([mine, theirs])
  const scoped = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(scoped.failed, 1)
  assert.equal(byId(store, 'q-theirs').status, 'pending')

  const all = await sweepExtensionJobs(store.db as any, { now: NOW })
  assert.equal(all.failed, 1)
  assert.equal(byId(store, 'q-theirs').status, 'failed')
})

test('sapuan: baris completed/failed tidak disentuh dan sapuan kedua tidak menghitung ulang', async () => {
  const store = seed([
    row('q-done', A_EXPIRED, { status: 'completed', completed_at: '2026-11-24T10:00:00Z' }),
    row('q-pending', A_EXPIRED),
  ])
  assert.equal((await sweepExtensionJobsNode(store.db as any, { userId: USER_ID, now: NOW })), 1)
  assert.equal(byId(store, 'q-done').status, 'completed')
  assert.equal((await sweepExtensionJobsNode(store.db as any, { userId: USER_ID, now: NOW })), 0)
})

test('BL-008: Node melengkapi RPC lama dan tidak menghitung ulang baris yang sudah disapu', async () => {
  const store = seed([
    row('q-expired', A_EXPIRED),
    row('q-old', A_OK, { scheduled_at: '2026-11-24T11:50:00Z', error_message: 'Gagal membuka tab.' }),
    row('q-fresh', A_OK),
  ])
  const calls: Array<{ name: string; args: any }> = []
  const db: any = {
    from: (t: string) => store.db.from(t),
    rpc: async (name: string, args: any) => {
      calls.push({ name, args })
      byId(store, 'q-expired').status = 'failed'
      return { data: 1, error: null }
    },
  }
  const res = await sweepExtensionJobs(db, { userId: USER_ID, now: NOW, staleAfterMs: 300_000 })
  assert.deepEqual(res, { failed: 2, via: 'rpc' })
  assert.deepEqual(calls, [{ name: 'sweep_extension_apply_jobs', args: { p_user_id: USER_ID, p_stale_after_seconds: 300 } }])
  assert.equal(byId(store, 'q-expired').status, 'failed')
  assert.match(byId(store, 'q-old').error_message, /Gagal membuka tab\./)
  assert.equal(byId(store, 'q-fresh').status, 'pending')
})

test('sapuan: galat RPC selain "fungsi belum ada" dilempar, bukan ditelan', async () => {
  const db: any = { from: () => { throw new Error('tidak boleh dipakai') }, rpc: async () => ({ data: null, error: { code: '42501', message: 'permission denied' } }) }
  await assert.rejects(sweepExtensionJobs(db, { userId: USER_ID, now: NOW }), /sweep rpc failed/)
})

test('klaim menyapu tugas pengguna lebih dulu: baris persetujuan kedaluwarsa gagal, baris sehat diklaim', async () => {
  const store = seed([
    row('q-expired', A_EXPIRED, { scheduled_at: '2026-11-24T11:00:00Z' }),
    row('q-ok', A_OK),
  ])
  const job = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })
  assert.equal(job?.queueJobId, 'q-ok')
  assert.equal(byId(store, 'q-expired').status, 'failed')
  assert.equal(byId(store, 'q-expired').error_message, EXPIRED_MESSAGE)
})

test('klaim: baris processing basi dengan jatah habis menjadi failed (tidak diklaim ulang tanpa akhir)', async () => {
  const store = seed([row('q-stuck', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:40:00Z' })])
  const job = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })
  assert.equal(job, null)
  assert.equal(byId(store, 'q-stuck').status, 'failed')
  assert.equal(byId(store, 'q-stuck').error_message, EXHAUSTED_MESSAGE)
})

// ---- BL-008: tugas extension_apply berstatus pending yang nyasar & skema production tanpa updated_at ----

test('BL-008 sapuan: skema production tanpa kolom updated_at di automation_queue tetap menyapu baris basi', async () => {
  const store = makeExtensionTestDb(
    {
      jobs: [{ id: JOB_ID, title: 'Backend', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' }],
      approval_requests: approvals.map((a) => ({ ...a })),
      automation_queue: [
        row('q-prod-stuck', A_OK, {
          status: 'pending',
          retry_count: 0,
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
    { missingColumns: { automation_queue: ['updated_at'] } }
  )
  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(res.via, 'node')
  assert.equal(res.failed, 2)
  assert.equal(byId(store, 'q-prod-stuck').status, 'failed')
  assert.match(byId(store, 'q-prod-stuck').error_message, /Gagal membuka tab\./)
  assert.equal('updated_at' in byId(store, 'q-prod-stuck'), false)
  assert.equal(byId(store, 'q-prod-expired').status, 'failed')
  assert.equal(byId(store, 'q-prod-expired').error_message, EXPIRED_MESSAGE)
})

test('BL-008 sapuan: pending nyasar dengan galat > 5 menit & pending jatah habis disapu; pending segar/izin/user_stopped dibiarkan', async () => {
  const store = seed([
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

  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(res.failed, 2)
  assert.equal(byId(store, 'q-stray-tab').status, 'failed')
  assert.match(byId(store, 'q-stray-tab').error_message, /Gagal membuka tab\./)
  assert.equal(byId(store, 'q-pending-exhausted').status, 'failed')
  assert.equal(byId(store, 'q-pending-exhausted').error_message, EXHAUSTED_MESSAGE)

  for (const id of ['q-fresh-retry', 'q-fresh-no-err', 'q-perm-wait', 'q-user-stopped']) {
    assert.equal(byId(store, id).status, 'pending', `${id} tidak boleh disapu`)
  }
})

test('BL-008 sapuan: tugas pending untuk persetujuan yang sudah terkirim/ditutup/diklaim atau tanpa approval_id ikut disapu', async () => {
  const A_SENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11'
  const A_CLOSED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12'
  const A_CLAIMED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa13'
  const A_ACTIVE_PROC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa14'
  const store = makeExtensionTestDb(
    {
      approval_requests: [
        { id: A_SENT, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },
        { id: A_CLOSED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },
        { id: A_CLAIMED, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },
        { id: A_ACTIVE_PROC, user_id: USER_ID, job_id: JOB_ID, status: 'approved', expires_at: FUTURE },
      ],
      application_logs: [
        { id: 'l-sent', user_id: USER_ID, action: 'apply', status: 'success', details: { approval_request_id: A_SENT } },
        { id: 'l-closed', user_id: USER_ID, action: 'apply', status: 'incomplete', details: { approval_request_id: A_CLOSED, reason: 'user_closed' } },
      ],
      approval_submit_claims: [
        { approval_request_id: A_CLAIMED, user_id: USER_ID, channel: 'extension', created_at: '2026-11-24T11:59:30Z' },
        { approval_request_id: A_ACTIVE_PROC, user_id: USER_ID, channel: 'extension', created_at: '2026-11-24T11:59:30Z' },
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
    { missingColumns: { automation_queue: ['updated_at'] } }
  )

  const res = await sweepExtensionJobs(store.db as any, { userId: USER_ID, now: NOW })
  assert.equal(res.failed, 4)
  assert.equal(byId(store, 'q-sent').status, 'failed')
  assert.equal(byId(store, 'q-sent').error_message, RESOLVED_MESSAGE)
  assert.equal(byId(store, 'q-closed').status, 'failed')
  assert.equal(byId(store, 'q-closed').error_message, RESOLVED_MESSAGE)
  assert.equal(byId(store, 'q-claimed-pending').status, 'failed')
  assert.equal(byId(store, 'q-claimed-pending').error_message, RESOLVED_MESSAGE)
  assert.equal(byId(store, 'q-no-approval').status, 'failed')
  assert.equal(byId(store, 'q-no-approval').error_message, MISSING_APPROVAL_MESSAGE)
  assert.equal(byId(store, 'q-active-proc').status, 'processing', 'ekstensi yang sedang mengirim tidak boleh diputus')
})

// STATUS BL-008: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-sweep.test.ts, tests/integration/approvals.test.ts) | E2E BELUM
test('BL-008: tugas yang telah berubah sejak dibaca tidak ditimpa oleh sapuan', async () => {
  const pending = row('q-wait', A_OK, { error_message: 'Gagal membuka tab.', scheduled_at: '2026-11-24T11:50:00Z' })
  const processing = row('q-live', A_OK, { status: 'processing', retry_count: 3, heartbeat_at: '2026-11-24T11:50:00Z' })
  const store = seed([{ ...pending }, { ...processing }])
  byId(store, pending.id).error_message = 'user_stopped'
  byId(store, processing.id).heartbeat_at = NOW.toISOString()

  assert.equal(await failExtensionQueueRow(store.db, pending, 'basi', NOW.toISOString()), false)
  assert.equal(await failExtensionQueueRow(store.db, processing, 'basi', NOW.toISOString()), false)
  assert.equal(byId(store, pending.id).status, 'pending')
  assert.equal(byId(store, processing.id).status, 'processing')
})

test('BL-008: ID persetujuan rusak atau lintas pengguna dipisahkan dari persetujuan yang sah', async () => {
  const store = seed([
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

  assert.equal(await sweepExtensionJobsNode(store.db, { now: NOW }), 2)
  assert.equal(byId(store, 'q-healthy').status, 'pending')
  assert.equal(byId(store, 'q-invalid').error_message, MISSING_APPROVAL_MESSAGE)
  assert.equal(byId(store, 'q-foreign').status, 'failed')
})
