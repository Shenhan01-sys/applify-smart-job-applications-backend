import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { FakeDb } from './helpers/fakeDb.ts'
import { makeExtensionTestDb } from './extension-test-db.js'
import { approvalRoutes } from '../api/routes/approval.js'
import {
  EXTENSION_PROCESSING_STALE_MS,
  WORKER_PROCESSING_STALE_MS,
  STALE_EXTENSION_MESSAGE,
  STALE_WORKER_MESSAGE,
  isStaleProcessingJob,
  retireStaleApprovalJobs,
  retireStaleApprovalJobsSafe,
} from '../services/stale-queue-jobs.ts'

/**
 * BL-001: tugas `processing` yang sudah mati tidak boleh menahan "Coba lagi", "Sudah terkirim", "Belum terkirim, ulangi",
 * "Tutup", dan "Lanjutkan di ekstensi" dengan 409 "Agent is already working". Bentuk baris mengikuti baris extension_apply
 * production (kolom diambil dari information_schema dan baris selesai 3 Des 2026): processed_at dan heartbeat_at terisi saat
 * diklaim, retry_count naik saat direklaim, tanpa kolom updated_at. Tidak ada baris `processing` yang macet di production saat
 * ini (dicek 4 Des 2026), jadi baris macetnya dibuat dari bentuk itu dengan heartbeat yang berhenti.
 */

const USER = 'e81361f2-2b72-4617-a950-2ab60087cea6'
const OTHER_USER = '11111111-2222-3333-4444-555555555555'
const APPROVAL = 'a5907670-3c03-4b0f-bde1-4a253a77ef06'
const OTHER_APPROVAL = 'ea22461f-704f-4ef7-800e-e7bfea329a3d'
const NOW = new Date('2026-12-03T10:00:00.000Z')
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()

const extJob = (over: Record<string, any> = {}) => ({
  id: `ext-${Math.random()}`,
  user_id: USER,
  job_type: 'extension_apply',
  status: 'processing',
  payload: { approval_request_id: APPROVAL, job_id: 'job-1', approved: true },
  priority: 5,
  retry_count: 0,
  max_retries: 3,
  created_at: minutesAgo(30),
  processed_at: minutesAgo(29),
  heartbeat_at: minutesAgo(20),
  claimed_by: 'lease-1',
  ...over,
})
const workerJob = (over: Record<string, any> = {}) =>
  extJob({ job_type: 'apply', heartbeat_at: null, claimed_by: null, processed_at: minutesAgo(45), created_at: minutesAgo(46), ...over })

// ---- isStaleProcessingJob: batas waktu ---------------------------------------------------------------------

test('isStaleProcessingJob: ekstensi memakai heartbeat dengan batas 5 menit', () => {
  const now = NOW.getTime()
  assert.equal(EXTENSION_PROCESSING_STALE_MS, 5 * 60_000)
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: minutesAgo(6) }), now), true)
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: minutesAgo(4) }), now), false)
  // Heartbeat baru mengalahkan processed_at yang lama: tugas panjang yang masih berdetak tidak dimatikan.
  assert.equal(isStaleProcessingJob(extJob({ processed_at: minutesAgo(90), heartbeat_at: minutesAgo(1) }), now), false)
})

test('isStaleProcessingJob: tanpa heartbeat dipakai processed_at, lalu created_at', () => {
  const now = NOW.getTime()
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: minutesAgo(6) }), now), true)
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: minutesAgo(2) }), now), false)
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: null, processed_at: null, created_at: minutesAgo(8) }), now), true)
})

test('isStaleProcessingJob: worker tanpa heartbeat memakai batas 30 menit', () => {
  const now = NOW.getTime()
  assert.equal(WORKER_PROCESSING_STALE_MS, 30 * 60_000)
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(31) }), now), true)
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(29) }), now), false)
  // 6 menit sudah mati untuk ekstensi tetapi masih wajar untuk worker.
  assert.equal(isStaleProcessingJob(workerJob({ processed_at: minutesAgo(6) }), now), false)
})

test('isStaleProcessingJob: bukan processing, tanpa tanda waktu, atau waktu rusak: tidak dianggap mati (gagal tertutup)', () => {
  const now = NOW.getTime()
  for (const status of ['pending', 'completed', 'failed']) {
    assert.equal(isStaleProcessingJob(extJob({ status, heartbeat_at: minutesAgo(60) }), now), false, status)
  }
  assert.equal(isStaleProcessingJob({ job_type: 'apply', status: 'processing' }, now), false)
  assert.equal(isStaleProcessingJob(extJob({ heartbeat_at: 'bukan tanggal', processed_at: null, created_at: null }), now), false)
})

// ---- retireStaleApprovalJobs ------------------------------------------------------------------------------

test('retireStaleApprovalJobs: tugas ekstensi macet ditandai failed dengan pesan jelas, tanpa kolom updated_at, klaim kirim tidak disentuh', async () => {
  const stuck = extJob({ id: 'stuck' })
  const db = new FakeDb({
    automation_queue: [stuck],
    approval_submit_claims: [{ approval_request_id: APPROVAL, user_id: USER, channel: 'extension', created_at: minutesAgo(29) }],
  })
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)
  const row = db.rows('automation_queue')[0]
  assert.equal(row.status, 'failed')
  assert.equal(row.completed_at, NOW.toISOString())
  assert.equal(row.error_message, STALE_EXTENSION_MESSAGE)
  assert.equal('updated_at' in row, false, 'production tidak punya kolom updated_at di automation_queue')
  assert.equal(db.rows('approval_submit_claims').length, 1, 'pengaman satu-persetujuan-satu-kiriman tetap utuh')
  const update = db.writes.find((w) => w.op === 'update')
  assert.deepEqual(Object.keys(update!.payload).sort(), ['completed_at', 'error_message', 'status'])
})

test('retireStaleApprovalJobs: tugas worker macet > 30 menit ditandai failed dengan pesan worker', async () => {
  const db = new FakeDb({ automation_queue: [workerJob({ id: 'w' })] })
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)
  assert.equal(db.rows('automation_queue')[0].status, 'failed')
  assert.equal(db.rows('automation_queue')[0].error_message, STALE_WORKER_MESSAGE)
})

test('retireStaleApprovalJobs: yang masih hidup, pending, selesai, milik persetujuan atau pengguna lain tidak disentuh', async () => {
  const keep = [
    extJob({ id: 'alive', heartbeat_at: minutesAgo(2) }),
    extJob({ id: 'pending', status: 'pending', heartbeat_at: null, processed_at: null }),
    extJob({ id: 'done', status: 'completed', heartbeat_at: null }),
    extJob({ id: 'other-approval', payload: { approval_request_id: OTHER_APPROVAL } }),
    extJob({ id: 'other-user', user_id: OTHER_USER }),
    workerJob({ id: 'worker-fresh', processed_at: minutesAgo(10) }),
    extJob({ id: 'email', job_type: 'email_apply' }),
  ]
  const db = new FakeDb({ automation_queue: keep })
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 0)
  assert.deepEqual(db.rows('automation_queue').map((r) => r.status), keep.map((r) => r.status))
  assert.equal(db.writes.length, 0)
})

test('retireStaleApprovalJobs: heartbeat yang tiba di antara pembacaan dan penulisan menyelamatkan barisnya', async () => {
  const db = new FakeDb({ automation_queue: [extJob({ id: 'x' })] })
  const origFrom = db.from.bind(db)
  let calls = 0
  ;(db as any).from = (table: string) => {
    // Panggilan kedua ke automation_queue adalah UPDATE: ekstensi mengirim heartbeat tepat sebelum itu.
    if (table === 'automation_queue' && ++calls === 2) db.rows('automation_queue')[0].heartbeat_at = NOW.toISOString()
    return origFrom(table)
  }
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 0)
  assert.equal(db.rows('automation_queue')[0].status, 'processing')
})

test('retireStaleApprovalJobs: database tanpa kolom heartbeat_at (migrasi belum jalan) memakai processed_at', async () => {
  const row = extJob({ id: 'old-schema', processed_at: minutesAgo(12) })
  delete (row as any).heartbeat_at
  const db = new FakeDb({ automation_queue: [row] })
  const origFrom = db.from.bind(db)
  ;(db as any).from = (table: string) => {
    const q = origFrom(table) as any
    if (table !== 'automation_queue') return q
    const select = q.select.bind(q)
    q.select = (cols?: string, opts?: any) => {
      if (typeof cols === 'string' && cols.includes('heartbeat_at')) {
        // PostgREST menolak kolom yang tidak ada.
        q.then = (ok: any) => Promise.resolve({ data: null, error: { code: '42703', message: 'column automation_queue.heartbeat_at does not exist' } }).then(ok)
        return q
      }
      return select(cols, opts)
    }
    return q
  }
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)
  assert.equal(db.rows('automation_queue')[0].status, 'failed')
})

test('retireStaleApprovalJobsSafe: galat database dicatat, tidak dilempar, dan tidak ada yang ditulis', async () => {
  const db = new FakeDb({ automation_queue: [extJob()] })
  db.failOn('automation_queue', 'select', 'db mati')
  const warn = console.warn
  const logged: string[] = []
  console.warn = (...a: unknown[]) => void logged.push(a.join(' '))
  try {
    assert.equal(await retireStaleApprovalJobsSafe(db, USER, APPROVAL, NOW), 0)
  } finally {
    console.warn = warn
  }
  assert.equal(logged.length, 1)
  assert.equal(db.rows('automation_queue')[0].status, 'processing')
})

// ---- Rute: semua tindakan kartu tidak lagi dijawab 409 agent_working oleh tugas mati ---------------------------

const seedApproval = (over: Record<string, any> = {}) => ({
  id: APPROVAL,
  user_id: USER,
  job_id: 'job-1',
  application_id: 'app-1',
  job_title: 'Senior Product Designer',
  company: 'Amar Bank',
  platform: 'extension',
  apply_channel: 'extension',
  cover_letter: 'Surat',
  answers: [],
  status: 'approved',
  expires_at: '2999-01-01T00:00:00.000Z',
  ...over,
})

// Rute memakai jam sungguhan (new Date()), jadi baris rute dibuat relatif terhadap jam sungguhan, bukan NOW tetap.
const realAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const stuckExt = (over: Record<string, any> = {}) =>
  extJob({ created_at: realAgo(30), processed_at: realAgo(29), heartbeat_at: realAgo(20), ...over })

async function routeApp(tables: Record<string, any[]>) {
  const store = makeExtensionTestDb({
    approval_requests: [seedApproval()],
    ai_applications: [{ id: 'app-1', user_id: USER, status: 'ready' }],
    ...tables,
  })
  const app = Fastify()
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: USER }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: store.db, guard: { checkActionRateLimit: async () => {} } })
  return { app, store }
}

test('POST /close: tugas ekstensi macet tidak lagi menahan Tutup (sebelumnya 409 agent_working)', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/close` })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(store.tables.automation_queue[0].status, 'failed')
  assert.equal(store.tables.application_logs.at(-1)?.details?.reason, 'user_closed')
})

test('POST /mark-sent: tugas ekstensi macet tidak lagi menahan Sudah terkirim', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/mark-sent` })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(store.tables.automation_queue[0].status, 'failed')
  assert.equal(store.tables.application_logs.at(-1)?.status, 'success')
})

test('POST /not-sent: tugas ekstensi macet tidak lagi menahan Belum terkirim, ulangi', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/not-sent` })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(store.tables.automation_queue[0].status, 'failed')
  assert.ok(res.json().new_approval_id)
})

test('POST /rerun: tugas ekstensi macet ditutup, tugas baru masuk antrean (sebelumnya 409)', async () => {
  const { app, store } = await routeApp({ automation_queue: [stuckExt({ id: 'stuck' })] })
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun` })
  assert.equal(res.statusCode, 200, res.body)
  const rows = store.tables.automation_queue
  assert.equal(rows.find((r: any) => r.id === 'stuck').status, 'failed')
  const fresh = rows.find((r: any) => r.id !== 'stuck')
  assert.equal(fresh.job_type, 'extension_apply')
  assert.equal(fresh.status, 'pending')
})

test('tugas ekstensi yang masih berdetak tetap menahan semua tindakan kartu dengan 409 (tidak ada kiriman ganda)', async () => {
  const live = stuckExt({ id: 'live', heartbeat_at: realAgo(1), processed_at: realAgo(10) })
  for (const action of ['rerun', 'close', 'mark-sent', 'not-sent'] as const) {
    const { app, store } = await routeApp({ automation_queue: [{ ...live }] })
    const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/${action}` })
    assert.equal(res.statusCode, 409, `${action}: ${res.body}`)
    assert.equal(store.tables.automation_queue.length, 1, action)
    assert.equal(store.tables.automation_queue[0].status, 'processing', action)
  }
})

// ---- BL-008: tugas extension_apply pending nyasar ("Gagal membuka tab.") tidak menahan kartu /approvals ----

test('BL-008 retireStaleApprovalJobs: tugas extension_apply pending nyasar > 5 menit dengan "Gagal membuka tab." ditutup tanpa updated_at', async () => {
  const strayPending = extJob({
    id: 'stray-pending',
    status: 'pending',
    retry_count: 0,
    max_retries: 3,
    error_message: 'Gagal membuka tab.',
    created_at: minutesAgo(20),
    scheduled_at: minutesAgo(19),
    processed_at: null,
    heartbeat_at: null,
    claimed_by: null,
  })
  const freshRetry = extJob({
    id: 'fresh-retry',
    status: 'pending',
    retry_count: 0,
    max_retries: 3,
    error_message: 'Gagal membuka tab.',
    created_at: minutesAgo(1),
    scheduled_at: minutesAgo(0.5),
    processed_at: null,
    heartbeat_at: null,
    claimed_by: null,
  })
  const db = new FakeDb({ automation_queue: [strayPending, freshRetry] })
  assert.equal(await retireStaleApprovalJobs(db, USER, APPROVAL, NOW), 1)
  assert.equal(db.rows('automation_queue').find((r) => r.id === 'stray-pending')?.status, 'failed')
  assert.match(db.rows('automation_queue').find((r) => r.id === 'stray-pending')?.error_message, /Gagal membuka tab\./)
  assert.equal('updated_at' in db.rows('automation_queue').find((r) => r.id === 'stray-pending')!, false)
  assert.equal(db.rows('automation_queue').find((r) => r.id === 'fresh-retry')?.status, 'pending')
})

test('BL-008 POST /rerun & /close: tugas pending nyasar ("Gagal membuka tab.") ditutup sehingga kartu tidak macet 409', async () => {
  const stray = () =>
    extJob({
      id: 'stray',
      status: 'pending',
      retry_count: 0,
      max_retries: 3,
      error_message: 'Gagal membuka tab.',
      created_at: realAgo(20),
      scheduled_at: realAgo(19),
      processed_at: null,
      heartbeat_at: null,
      claimed_by: null,
    })

  const rerunCase = await routeApp({ automation_queue: [stray()] })
  const rerunRes = await rerunCase.app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun` })
  assert.equal(rerunRes.statusCode, 200, rerunRes.body)
  assert.equal(rerunCase.store.tables.automation_queue.find((r: any) => r.id === 'stray').status, 'failed')
  assert.equal(rerunCase.store.tables.automation_queue.filter((r: any) => r.status === 'pending').length, 1)

  const closeCase = await routeApp({ automation_queue: [stray()] })
  const closeRes = await closeCase.app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/close` })
  assert.equal(closeRes.statusCode, 200, closeRes.body)
  assert.equal(closeCase.store.tables.automation_queue[0].status, 'failed')
})
