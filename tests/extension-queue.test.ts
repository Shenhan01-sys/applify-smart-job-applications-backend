// Berkas tes ini menguji: api/routes/approval.js, services/queue-guard.js, services/queue.service.js, services/extension-planner.js. Isinya 10 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan); model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/extension-queue.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js
import { ApprovalChannelConflictError } from '../services/queue-guard.js'  // Impor ApprovalChannelConflictError dari ../services/queue-guard.js
import { QueueService } from '../services/queue.service.js'  // Impor QueueService dari ../services/queue.service.js
import { detectExtensionBlocker, ExtensionPlanner } from '../services/extension-planner.js'  // Impor detectExtensionBlocker, ExtensionPlanner dari ../services/extension-planner.js
import { rerunApproval } from '../services/rerun-guard.js'  // Impor rerunApproval dari ../services/rerun-guard.js
import { claimNextExtensionJob, EXTENSION_LEASE_STALE_MS, heartbeatExtensionJob, releaseExtensionJob } from '../services/extension-queue.js'  // Impor claimNextExtensionJob, EXTENSION_LEASE_STALE_MS, heartbea... dari ../services/extension-queue.js
import { buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, OTHER_USER_ID, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T12:00:00Z')  // Buat objek Date
// Relatif terhadap waktu tes: tanggal tetap (25 November 2026 12:00 UTC) membuat tes gagal begitu tanggal itu lewat.
const FUTURE = new Date(Date.now() + 7 * 24 * 3600_000).toISOString()
const JOB_ID = '22222222-2222-4222-8222-222222222201'  // Konstanta data uji JOB_ID
const APPROVAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL_ID
const QUEUE_ID_1 = 'qqqqqqqq-1111-4111-8111-111111111111'.replace(/q/g, 'a')  // Konstanta data uji QUEUE_ID_1
const QUEUE_ID_2 = 'bbbbbbbb-2222-4222-8222-222222222222'  // Konstanta data uji QUEUE_ID_2
const OTHER_QUEUE_ID = 'cccccccc-3333-4333-8333-333333333333'  // Konstanta data uji OTHER_QUEUE_ID

function seedStore(over: Partial<Record<string, any[]>> = {}) {  // Pembantu tes: fungsi seedStore
  return makeExtensionTestDb({
    jobs: [
      {
        id: JOB_ID,  // Field id pada data uji
        title: 'Backend Engineer',  // Field title pada data uji
        company: 'Acme ID',  // Field company pada data uji
        platform_source: 'jobstreet',  // Field platform_source pada data uji
        external_url: 'https://id.jobstreet.com/id/job/96011760',  // Field external_url pada data uji
        description: '',  // Field description pada data uji
      },
    ],
    approval_requests: [
      {
        id: APPROVAL_ID,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_id: JOB_ID,  // Field job_id pada data uji
        application_id: 'app-1',  // Field application_id pada data uji
        status: 'approved',  // Field status pada data uji
        apply_channel: 'extension',  // Field apply_channel pada data uji
        expires_at: FUTURE,  // Field expires_at pada data uji
        cover_letter: 'Halo tim.',  // Field cover_letter pada data uji
      },
    ],
    automation_queue: [],  // Field automation_queue pada data uji
    approval_submit_claims: [],  // Field approval_submit_claims pada data uji
    ...over,
  })
}

// Skenario uji: Paket A mutual exclusion: satu persetujuan tidak bisa masuk antrean worker dan ekstensi sekaligus
test('Paket A mutual exclusion: satu persetujuan tidak bisa masuk antrean worker dan ekstensi sekaligus', async () => {
  const store = seedStore()  // Siapkan database palsu di memori
  const qs = new QueueService(store.db as any)  // Buat objek QueueService

  // Persetujuan berkanal extension ditolak masuk worker `apply`.
  await assert.rejects(qs.addApprovedApplyJob(USER_ID, APPROVAL_ID), ApprovalChannelConflictError)
  assert.equal(store.tables.automation_queue.length, 0)  // Cek: store.tables.automation_queue.length sama dengan 0

  // Masuk kanal ekstensi berhasil sekali; percobaan kedua atau ke worker ditolak (409 conflict).
  const first = await qs.addApprovedExtensionApplyJob(USER_ID, APPROVAL_ID)
  assert.ok(first.id)  // Cek: first.id bernilai benar
  assert.equal(store.tables.automation_queue[0].job_type, 'extension_apply')  // Cek: store.tables.automation_queue[0].job_type sama dengan 'extension_apply'

  await assert.rejects(qs.addApprovedExtensionApplyJob(USER_ID, APPROVAL_ID), ApprovalChannelConflictError)  // Harus ditolak dengan galat yang diharapkan
  await assert.rejects(qs.addApprovedApplyJob(USER_ID, APPROVAL_ID), ApprovalChannelConflictError)  // Harus ditolak dengan galat yang diharapkan
})

// Skenario uji: Paket A mutual exclusion (balapan worker vs ekstensi): rerun dan authorize-submit menolak kanal lain
test('Paket A mutual exclusion (balapan worker vs ekstensi): rerun dan authorize-submit menolak kanal lain', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    approval_requests: [
      {
        id: APPROVAL_ID,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_id: JOB_ID,  // Field job_id pada data uji
        application_id: 'app-1',  // Field application_id pada data uji
        status: 'approved',  // Field status pada data uji
        apply_channel: 'worker',  // Field apply_channel pada data uji
        expires_at: FUTURE,  // Field expires_at pada data uji
      },
    ],
    automation_queue: [
      {
        id: QUEUE_ID_1,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_type: 'apply',  // Field job_type pada data uji
        status: 'processing',  // Field status pada data uji
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },  // Field payload pada data uji
        created_at: NOW.toISOString(),  // Field created_at pada data uji
      },
    ],
  })

  // Rerun sementara aktif ditolak 409.
  const rerunRes = await rerunApproval(store.db as any, new QueueService(store.db as any), USER_ID, APPROVAL_ID, NOW)
  assert.equal(rerunRes.status, 409)  // Cek: rerunRes.status sama dengan 409

  // Ekstensi yang mencoba authorize-submit untuk persetujuan yang sedang dikerjakan worker ditolak 409 agent_working.
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const authRes = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/authorize-submit',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: {
      approvalId: APPROVAL_ID,  // Field approvalId pada data uji
      jobId: JOB_ID,  // Field jobId pada data uji
      pageUrl: 'https://id.jobstreet.com/id/job/96011760/apply',  // Field pageUrl pada data uji
      missingRequiredCount: 0,  // Field missingRequiredCount pada data uji
    },
  })
  assert.equal(authRes.statusCode, 409)  // Cek: authRes.statusCode sama dengan 409
  assert.equal(authRes.json().code, 'agent_working')  // Cek: authRes.json().code sama dengan 'agent_working'
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
})

// Skenario uji: POST /api/extension/jobs/claim, heartbeat, dan release: 204 kosong, isolasi pemilik, dan reclaim > 5 menit
test('POST /api/extension/jobs/claim, heartbeat, dan release: 204 kosong, isolasi pemilik, dan reclaim > 5 menit', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [
      {
        id: QUEUE_ID_1,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_type: 'extension_apply',  // Field job_type pada data uji
        status: 'pending',  // Field status pada data uji
        priority: 0,  // Field priority pada data uji
        retry_count: 0,  // Field retry_count pada data uji
        max_retries: 3,  // Field max_retries pada data uji
        scheduled_at: '2026-11-24T11:59:00Z',  // Field scheduled_at pada data uji
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },  // Field payload pada data uji
      },
      {
        id: OTHER_QUEUE_ID,  // Field id pada data uji
        user_id: OTHER_USER_ID,  // Field user_id pada data uji
        job_type: 'extension_apply',  // Field job_type pada data uji
        status: 'pending',  // Field status pada data uji
        priority: 0,  // Field priority pada data uji
        retry_count: 0,  // Field retry_count pada data uji
        max_retries: 3,  // Field max_retries pada data uji
        scheduled_at: '2026-11-24T11:58:00Z',  // Field scheduled_at pada data uji
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },  // Field payload pada data uji
      },
    ],
  })

  let fakeNowMs = NOW.getTime()  // Panggil NOW.getTime
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => fakeNowMs })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  // 1. Claim mengambil hanya pekerjaan milik USER_ID.
  const claim1 = await app.inject({ method: 'POST', url: '/api/extension/jobs/claim', headers: { authorization: `Bearer ${token}` }, payload: { claimer: 'ext-a' } })
  assert.equal(claim1.statusCode, 200)  // Cek: claim1.statusCode sama dengan 200
  const job = claim1.json().job  // Panggil claim1.json
  assert.equal(job.queueJobId, QUEUE_ID_1)  // Cek: job.queueJobId sama dengan QUEUE_ID_1
  assert.equal(job.approvalId, APPROVAL_ID)  // Cek: job.approvalId sama dengan APPROVAL_ID
  assert.equal(job.applyUrl, 'https://id.jobstreet.com/id/job/96011760')  // Cek: job.applyUrl sama dengan 'https://id.jobstreet.com/id/job/96011760'
  assert.equal(store.tables.automation_queue[0].status, 'processing')  // Cek: store.tables.automation_queue[0].status sama dengan 'processing'

  // 2. Claim kedua saat masih processing + heartbeat segar -> 204 No Content.
  const claim2 = await app.inject({ method: 'POST', url: '/api/extension/jobs/claim', headers: { authorization: `Bearer ${token}` } })
  assert.equal(claim2.statusCode, 204)  // Cek: claim2.statusCode sama dengan 204

  // 3. Pengguna tidak boleh mengirim heartbeat / release ke tugas milik pengguna lain (404).
  const crossHb = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: `/api/extension/jobs/${OTHER_QUEUE_ID}/heartbeat`,  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
  })
  assert.equal(crossHb.statusCode, 404)  // Cek: crossHb.statusCode sama dengan 404

  // 4. Heartbeat valid menjaga masa sewa hidup pada +4 menit.
  fakeNowMs += 4 * 60_000
  const hb = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Field method pada data uji
    url: `/api/extension/jobs/${QUEUE_ID_1}/heartbeat`,  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
  })
  assert.equal(hb.statusCode, 200)  // Cek: hb.statusCode sama dengan 200
  const afterHbClaim = await app.inject({ method: 'POST', url: '/api/extension/jobs/claim', headers: { authorization: `Bearer ${token}` } })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(afterHbClaim.statusCode, 204, 'masih segar sesudah heartbeat, tidak diklaim ganda')  // Cek: afterHbClaim.statusCode sama dengan 204 (masih segar sesudah heartbeat, tidak diklaim ganda)

  // 5. Heartbeat putus > 5 menit -> otomatis dapat diklaim ulang oleh ekstensi lain.
  fakeNowMs += EXTENSION_LEASE_STALE_MS + 1000
  const reclaimed = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/jobs/claim',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: { claimer: 'ext-b' },  // Field payload pada data uji
  })
  assert.equal(reclaimed.statusCode, 200)  // Cek: reclaimed.statusCode sama dengan 200
  assert.equal(reclaimed.json().job.queueJobId, QUEUE_ID_1)  // Cek: reclaimed.json().job.queueJobId sama dengan QUEUE_ID_1
  assert.equal(reclaimed.json().job.attempt, 2)  // Cek: reclaimed.json().job.attempt sama dengan 2

  // 6. Release mengembalikan tugas ke pending (delay 0 -> siap diambil lagi atau failed setelah max_retries).
  const rel = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: `/api/extension/jobs/${QUEUE_ID_1}/release`,  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: { error: 'tab ditutup sebelum selesai', delaySeconds: 0 },  // Field payload pada data uji
  })
  assert.equal(rel.statusCode, 200)  // Cek: rel.statusCode sama dengan 200
  assert.equal(rel.json().status, 'pending')  // Cek: rel.json().status sama dengan 'pending'
  assert.equal(rel.json().retryCount, 2)  // Cek: rel.json().retryCount sama dengan 2

  // Heartbeat ke job berstatus pending -> 409.
  const hbPending = await app.inject({
    method: 'POST',  // Field method pada data uji
    url: `/api/extension/jobs/${QUEUE_ID_1}/heartbeat`,  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
  })
  assert.equal(hbPending.statusCode, 409)  // Cek: hbPending.statusCode sama dengan 409
})

// Skenario uji: extension-queue: batas max_retries memutus loop reklamasi heartbeat macet
test('extension-queue: batas max_retries memutus loop reklamasi heartbeat macet', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [
      {
        id: QUEUE_ID_2,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_type: 'extension_apply',  // Field job_type pada data uji
        status: 'processing',  // Field status pada data uji
        retry_count: 3,  // Field retry_count pada data uji
        max_retries: 3,  // Field max_retries pada data uji
        heartbeat_at: '2026-11-24T11:40:00Z',  // Field heartbeat_at pada data uji
        processed_at: '2026-11-24T11:40:00Z',  // Field processed_at pada data uji
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID },  // Field payload pada data uji
      },
    ],
  })
  const got = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })  // Panggil claimNextExtensionJob
  assert.equal(got, null)  // Cek: got sama dengan null
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // Cek: store.tables.automation_queue[0].status sama dengan 'failed'
})

// Skenario uji: Paket B planner & report-run: login.seek.com (tanpa password) terdeteksi auth_required tanpa AI, awaiting_login menjaga antrean tetap aktif
test('Paket B planner & report-run: login.seek.com (tanpa password) terdeteksi auth_required tanpa AI, awaiting_login menjaga antrean tetap aktif', async () => {
  const blocker = detectExtensionBlocker({  // Panggil detectExtensionBlocker
    pageUrl: 'https://login.seek.com/login?protocol=oauth2&state=rahasia_xyz&redirect_uri=https://id.jobstreet.com/id/oauth/callback/',  // Field pageUrl pada data uji
    noticeText: 'Kirimkan saya kode masuk melalui email atau Masuk dengan Google',  // Field noticeText pada data uji
    hasPasswordInput: false,  // Field hasPasswordInput pada data uji
    controls: [{ controlId: 'c1', kind: 'text', label: 'Email address', groupLabel: '', name: 'email', placeholder: '', inputType: 'email', required: true, options: [], currentValue: '' }],  // Field controls pada data uji
  })
  assert.equal(blocker?.reason, 'auth_required')  // Cek: blocker?.reason sama dengan 'auth_required'

  let aiCalls = 0  // Variabel penampung aiCalls
  const planner = new ExtensionPlanner(async () => {  // Planner dengan pemanggil model AI palsu (stub)
    aiCalls++
    return { model: 'm', text: '{"actions":[]}' }
  }, () => NOW.getTime())

  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [
      {
        id: QUEUE_ID_1,  // Field id pada data uji
        user_id: USER_ID,  // Field user_id pada data uji
        job_type: 'extension_apply',  // Field job_type pada data uji
        status: 'processing',  // Field status pada data uji
        heartbeat_at: NOW.toISOString(),  // Field heartbeat_at pada data uji
        processed_at: NOW.toISOString(),  // Field processed_at pada data uji
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID },  // Field payload pada data uji
      },
    ],
  })

  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  const planRes = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',  // Field method pada data uji
    url: '/api/extension/plan-form',  // Field url pada data uji
    headers: { authorization: `Bearer ${token}` },  // Field headers pada data uji
    payload: {
      approvalId: APPROVAL_ID,  // Field approvalId pada data uji
      jobId: JOB_ID,  // Field jobId pada data uji
      pageUrl: 'https://login.seek.com/login?state=secret_token',  // Field pageUrl pada data uji
      noticeText: 'Kirimkan saya kode masuk melalui email',  // Field noticeText pada data uji
      hasPasswordInput: false,  // Field hasPasswordInput pada data uji
      controls: [{ controlId: 'c1', kind: 'text', label: 'Alamat email', inputType: 'email', required: true }],  // Field controls pada data uji
    },
  })
  assert.equal(planRes.statusCode, 200)  // Cek: planRes.statusCode sama dengan 200
  assert.equal(planRes.json().blocked, 'auth_required')  // Cek: planRes.json().blocked sama dengan 'auth_required'
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0

  const repLogin = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId: APPROVAL_ID,
      jobId: JOB_ID,
      queueJobId: QUEUE_ID_1,
      pageUrl: 'https://login.seek.com/login?state=secret_token&code=hidden',
      loginUrl: 'https://login.seek.com/login?state=secret_token#frag',
      outcome: 'awaiting_login',
      filledCount: 0,
    },
  })
  assert.equal(repLogin.statusCode, 200, repLogin.text)  // Cek: repLogin.statusCode sama dengan 200
  assert.equal(repLogin.json().logStatus, 'awaiting_login')  // Cek: repLogin.json().logStatus sama dengan 'awaiting_login'
  assert.equal(store.tables.automation_queue[0].status, 'processing', 'antrean tetap processing selama menunggu user login')  // Cek: store.tables.automation_queue[0].status sama dengan 'processing' (antrean tetap processing selama menunggu user login)
  const logRow = store.tables.application_logs[0]
  assert.equal(logRow.status, 'awaiting_login')  // Cek: logRow.status sama dengan 'awaiting_login'
  assert.equal(logRow.details.reason, 'awaiting_login')  // Cek: logRow.details.reason sama dengan 'awaiting_login'
  assert.equal(logRow.details.login_url, 'https://login.seek.com/login', 'query/hash OAuth tidak disimpan ke log')  // Cek: logRow.details.login_url sama dengan 'https://login.seek.com/login' (query/hash OAuth tidak disimpan ke log)
  assert.equal(logRow.details.queue_job_id, QUEUE_ID_1)  // Cek: logRow.details.queue_job_id sama dengan QUEUE_ID_1
  assert.equal(JSON.stringify(logRow).includes('secret_token'), false)  // Cek: JSON.stringify(logRow).includes('secret_token') sama dengan false

  // Sesudah user selesai login dan ekstensi mengisi form -> report ready menuntaskan baris antrean extension_apply.
  const repReady = await app.inject({
    method: 'POST',
    url: '/api/extension/report-run',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId: APPROVAL_ID,
      jobId: JOB_ID,
      queueJobId: QUEUE_ID_1,
      pageUrl: 'https://id.jobstreet.com/id/job/96011760/apply',
      outcome: 'ready',
      filledCount: 4,
      stepsCount: 3,
    },
  })
  assert.equal(repReady.statusCode, 200)  // Cek: repReady.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'completed')  // Cek: store.tables.automation_queue[0].status sama dengan 'completed'
  assert.equal(store.tables.application_logs.at(-1)?.details?.steps_count, 3)  // Cek: store.tables.application_logs.at(-1)?.details?.steps_count sama dengan 3

  await assert.rejects(heartbeatExtensionJob(store.db as any, USER_ID, QUEUE_ID_1, NOW), (err: any) => err?.code === 'job_not_processing')  // Harus ditolak dengan galat yang diharapkan
  await assert.rejects(releaseExtensionJob(store.db as any, USER_ID, QUEUE_ID_1, {}, NOW), (err: any) => err?.code === 'job_already_finished')  // Harus ditolak dengan galat yang diharapkan
})

// Skenario uji: POST /api/extension/plan-form memblokir captcha_blocked saat hasCaptchaIframe=true tanpa AI
test('POST /api/extension/plan-form memblokir captcha_blocked saat hasCaptchaIframe=true tanpa AI', async () => {
  let aiCalls = 0  // Variabel penampung aiCalls
  const planner = new ExtensionPlanner(async () => {  // Planner dengan pemanggil model AI palsu (stub)
    aiCalls++
    return { model: 'm', text: '{"actions":[]}' }
  }, () => NOW.getTime())
  const store = seedStore()  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()

  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/plan-form',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      approvalId: APPROVAL_ID,
      jobId: JOB_ID,
      pageUrl: 'https://www.kalibrr.com/login',
      noticeText: '',
      hasPasswordInput: true,
      hasCaptchaIframe: true,
      controls: [],
    },
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().blocked, 'captcha_blocked')  // Cek: res.json().blocked sama dengan 'captcha_blocked'
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0
})

// Skenario uji: POST /api/approvals/:id/approve merutekan kalibrr.id & jobstreet.com ke extension_apply vs greenhouse ke apply
test('POST /api/approvals/:id/approve merutekan kalibrr.id & jobstreet.com ke extension_apply vs greenhouse ke apply', async () => {
  const portalJobId = '22222222-2222-4222-8222-222222222211'
  const atsJobId = '22222222-2222-4222-8222-222222222212'
  const portalApprovalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa11'
  const atsApprovalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa12'
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [
      {
        id: portalJobId,
        title: 'Product Engineer',
        company: 'Kalibrr ID',
        platform_source: 'kalibrr',
        external_url: 'https://www.kalibrr.id/c/kalibrr/jobs/123/product-engineer',
        description: 'Masuk lewat portal',
      },
      {
        id: atsJobId,
        title: 'Platform Engineer',
        company: 'Acme ATS',
        platform_source: 'greenhouse',
        external_url: 'https://boards.greenhouse.io/acme/jobs/456',
        description: 'Formulir publik',
      },
    ],
    // Pengguna sudah memilih "selalu pakai ekstensi": persetujuan portal langsung diantrekan (tanpa meminta izin lagi).
    user_automation_settings: [{ id: 'set-1', user_id: USER_ID, extension_auto_use: true }],
    ai_applications: [
      { id: 'app-portal', user_id: USER_ID, job_id: portalJobId, status: 'pending_approval' },  // Baris data uji dengan id app-portal
      { id: 'app-ats', user_id: USER_ID, job_id: atsJobId, status: 'pending_approval' },  // Baris data uji dengan id app-ats
    ],
    approval_requests: [
      {
        id: portalApprovalId,
        user_id: USER_ID,
        job_id: portalJobId,
        application_id: 'app-portal',
        job_title: 'Product Engineer',
        company: 'Kalibrr ID',
        platform: 'kalibrr',
        status: 'pending',
        expires_at: FUTURE,
      },
      {
        id: atsApprovalId,
        user_id: USER_ID,
        job_id: atsJobId,
        application_id: 'app-ats',
        job_title: 'Platform Engineer',
        company: 'Acme ATS',
        platform: 'greenhouse',
        status: 'pending',
        expires_at: FUTURE,
      },
    ],
  })

  const app = Fastify()  // Panggil Fastify
  app.addHook('preHandler', async (req: any) => {
    req.user = { id: USER_ID }
  })
  await app.register(approvalRoutes, {  // Panggil app.register
    prefix: '/api/approvals',
    db: store.db,
    guard: { checkActionRateLimit: async () => ({ allowed: true }) as any },
  })

  const portalRes = await app.inject({ method: 'POST', url: `/api/approvals/${portalApprovalId}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(portalRes.statusCode, 200, portalRes.body)  // Cek: portalRes.statusCode sama dengan 200
  const portalQueue = store.tables.automation_queue.find((r) => r.payload?.approval_request_id === portalApprovalId)  // Panggil store.tables.automation_queue.find
  assert.equal(portalQueue?.job_type, 'extension_apply')  // Cek: portalQueue?.job_type sama dengan 'extension_apply'
  assert.equal(portalRes.json().apply_channel, 'extension')  // Cek: portalRes.json().apply_channel sama dengan 'extension'
  assert.equal(store.tables.approval_requests.find((r) => r.id === portalApprovalId)?.apply_channel, 'extension')

  const atsRes = await app.inject({ method: 'POST', url: `/api/approvals/${atsApprovalId}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(atsRes.statusCode, 200, atsRes.body)  // Cek: atsRes.statusCode sama dengan 200
  const atsQueue = store.tables.automation_queue.find((r) => r.payload?.approval_request_id === atsApprovalId)  // Panggil store.tables.automation_queue.find
  assert.equal(atsQueue?.job_type, 'apply')  // Cek: atsQueue?.job_type sama dengan 'apply'
  assert.equal(atsRes.json().apply_channel, 'worker')  // Cek: atsRes.json().apply_channel sama dengan 'worker'
  assert.equal(store.tables.approval_requests.find((r) => r.id === atsApprovalId)?.apply_channel, 'worker')
})

// Skenario uji: release: gagal berulang ("Gagal membuka tab.") dengan countRetry=false hanya gratis sekali lalu dihitung sampai failed
test('BL-008 release: gagal berulang ("Gagal membuka tab.") dengan countRetry=false hanya gratis sekali lalu dihitung sampai failed', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [
      {
        id: QUEUE_ID_1,
        user_id: USER_ID,
        job_type: 'extension_apply',
        status: 'pending',
        priority: 0,
        retry_count: 0,
        max_retries: 3,
        scheduled_at: '2026-11-24T11:59:00Z',
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },
      },
    ],
  })
  let nowMs = NOW.getTime()  // Panggil NOW.getTime

  // Pelepasan pertama karena gagal buka tab: gratis (retry_count tetap 0), status kembali pending.
  const c1 = await claimNextExtensionJob(store.db as any, USER_ID, { now: new Date(nowMs) })
  assert.ok(c1)  // Cek: c1 bernilai benar
  const r1 = await releaseExtensionJob(  // Panggil releaseExtensionJob
    store.db as any,
    USER_ID,
    QUEUE_ID_1,
    { countRetry: false, delaySeconds: 30, error: 'Gagal membuka tab.', leaseId: c1.lease_id },  // Baris data uji
    new Date(nowMs)
  )
  assert.equal(r1.status, 'pending')  // Cek: r1.status sama dengan 'pending'
  assert.equal(r1.retryCount, 0)  // Cek: r1.retryCount sama dengan 0

  // Pelepasan berulang akibat galat yang sama (walau ekstensi mengirim countRetry=false karena storage lokal hilang):
  // jatah tetap dihitung hingga mencapai max_retries = 3 -> failed.
  for (const expectedRetry of [1, 2, 3]) {
    nowMs += 31_000
    const claimed = await claimNextExtensionJob(store.db as any, USER_ID, { now: new Date(nowMs) })  // Panggil claimNextExtensionJob
    assert.ok(claimed, `claim sebelum retry ${expectedRetry}`)  // Cek: claimed bernilai benar
    const rel = await releaseExtensionJob(  // Panggil releaseExtensionJob
      store.db as any,
      USER_ID,
      QUEUE_ID_1,
      { countRetry: false, delaySeconds: 30, error: 'Gagal membuka tab.', leaseId: claimed.lease_id },  // Baris data uji
      new Date(nowMs)
    )
    assert.equal(rel.retryCount, expectedRetry)  // Cek: rel.retryCount sama dengan expectedRetry
    assert.equal(rel.status, expectedRetry >= 3 ? 'failed' : 'pending')  // Cek: rel.status sama dengan expectedRetry >= 3 ? 'failed' : 'pending'
  }
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // Cek: store.tables.automation_queue[0].status sama dengan 'failed'
})

// Skenario uji: claim: baris pending yang jatah percobaannya sudah habis tidak diklaim (ditandai failed)
test('BL-008 claim: baris pending yang jatah percobaannya sudah habis tidak diklaim (ditandai failed)', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [
      {
        id: QUEUE_ID_1,
        user_id: USER_ID,
        job_type: 'extension_apply',
        status: 'pending',
        priority: 0,
        retry_count: 3,
        max_retries: 3,
        scheduled_at: '2026-11-24T11:59:00Z',
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID, approved: true },
      },
    ],
  })
  const got = await claimNextExtensionJob(store.db as any, USER_ID, { now: NOW })  // Panggil claimNextExtensionJob
  assert.equal(got, null)  // Cek: got sama dengan null
  assert.equal(store.tables.automation_queue[0].status, 'failed')  // Cek: store.tables.automation_queue[0].status sama dengan 'failed'
})

// Skenario uji: dua pelepasan pemulihan service worker tetap mengikuti countRetry dari ekstensi
test('BL-008: dua pelepasan pemulihan service worker tetap mengikuti countRetry dari ekstensi', async () => {
  const store = seedStore({  // Siapkan database palsu di memori
    automation_queue: [{
      id: QUEUE_ID_1,
      user_id: USER_ID,
      job_type: 'extension_apply',
      status: 'processing',
      retry_count: 0,
      max_retries: 3,
      error_message: 'service_worker_restarted',
      payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID },
    }],
  })
  const release = await releaseExtensionJob(store.db, USER_ID, QUEUE_ID_1, {  // Panggil releaseExtensionJob
    countRetry: false,
    error: 'service_worker_restarted',
  }, NOW)
  assert.equal(release.retryCount, 0)  // Cek: release.retryCount sama dengan 0
  assert.equal(release.status, 'pending')  // Cek: release.status sama dengan 'pending'
})
