/**
 * UAT-045 / REQ-040 Fase 1: tembok akun portal (daftar, login, lengkapi profil) dan beranda portal.
 *
 * Data asli: run ekstensi responden 3 Des 2026 di Dealls "The Ten List – Partner Manager / Business Development (Bali)".
 * Fixture DOM `tests/fixtures/dealls-uat045/*.flat.html` diambil dari dealls.com pada 3 Des 2026 tanpa sesi, tanpa mengetik.
 * Teks halaman dibentuk seperti `noticeText` ekstensi (teks formulir + teks halaman, spasi dirapatkan).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { detectExtensionBlocker, ExtensionPlanner } from '../services/extension-planner.js'
import { isPortalHomeInsteadOfJob } from '../services/page-host.js'
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixtureText = (name: string): string =>
  readFileSync(join(here, 'fixtures', 'dealls-uat045', name), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

const JOB_URL = 'https://dealls.com/loker/partner-manager-business-development-bali~the-ten-list'
const NOW = new Date('2026-12-03T09:20:00Z')
const FUTURE = new Date(Date.now() + 7 * 24 * 3600_000).toISOString()
const JOB_ID = '22222222-2222-4222-8222-222222222245'
const APPROVAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0045'
const QUEUE_ID = 'bbbbbbbb-2222-4222-8222-222222220045'

// Label filter beranda persis seperti run produksi 3 Des 2026 09:23 UTC (antrean 1371a698).
const HOME_FILTER_CONTROLS = ['Level', 'Jenis', 'Tipe', 'Benefit', 'Lokasi', 'Gaji', 'Industri', 'Urutkan'].map((label, i) => ({
  controlId: `applify_c_${i + 1}`,
  kind: 'select',
  label,
  groupLabel: '',
  name: '',
  placeholder: '',
  inputType: 'search',
  required: false,
  options: [],
  currentValue: '',
}))

function seedStore() {
  return makeExtensionTestDb({
    jobs: [
      {
        id: JOB_ID,
        title: 'Partner Manager / Business Development (Bali)',
        company: 'The Ten List',
        platform_source: 'dealls',
        external_url: JOB_URL,
        description: '',
      },
    ],
    approval_requests: [
      {
        id: APPROVAL_ID,
        user_id: USER_ID,
        job_id: JOB_ID,
        application_id: 'app-45',
        status: 'approved',
        apply_channel: 'extension',
        expires_at: FUTURE,
        cover_letter: 'Halo tim.',
      },
    ],
    automation_queue: [
      {
        id: QUEUE_ID,
        user_id: USER_ID,
        job_type: 'extension_apply',
        status: 'processing',
        heartbeat_at: NOW.toISOString(),
        processed_at: NOW.toISOString(),
        payload: { job_id: JOB_ID, approval_request_id: APPROVAL_ID },
      },
    ],
    approval_submit_claims: [],
  })
}

test('UAT-045 /onboarding tanpa sesi (password + Confirm Password) = auth_required jenis signup', () => {
  const blocker = detectExtensionBlocker({
    pageUrl: 'https://dealls.com/onboarding',
    noticeText: fixtureText('dealls-onboarding-signup.flat.html'),
    hasPasswordInput: true,
    controls: [],
  })
  assert.equal(blocker?.reason, 'auth_required')
  assert.equal(blocker?.handoff, 'signup')
  assert.match(blocker?.note ?? '', /tidak mengetik atau menyimpan password/)
})

test('UAT-045 modal lamar yang berganti ke Sign In (tautan "Daftar" saja) = auth_required jenis login', () => {
  const text = fixtureText('dealls-easyapply-signin.flat.html')
  assert.match(text, /Daftar/, 'fixture asli memuat tautan Daftar, tetapi itu bukan formulir daftar')
  const blocker = detectExtensionBlocker({ pageUrl: JOB_URL, noticeText: text, hasPasswordInput: true, controls: [] })
  assert.equal(blocker?.reason, 'auth_required')
  assert.equal(blocker?.handoff, 'login')
})

test('UAT-045 Step 1 modal lamar tamu (tanpa password) tetap formulir lamaran biasa', () => {
  const blocker = detectExtensionBlocker({
    pageUrl: JOB_URL,
    noticeText: fixtureText('dealls-easyapply-guest-step1.flat.html'),
    hasPasswordInput: false,
    controls: HOME_FILTER_CONTROLS.slice(0, 2),
    jobUrl: JOB_URL,
  })
  assert.equal(blocker, null)
})

test('UAT-045 /onboarding dengan sesi (Nomor WhatsApp, tanpa password) = profile_incomplete, bukan formulir lamaran', () => {
  // Bentuk run produksi 09:21 UTC (antrean 44032574): satu kolom wajib "Nomor WhatsApp" di https://dealls.com/onboarding.
  const blocker = detectExtensionBlocker({
    pageUrl: 'https://dealls.com/onboarding',
    noticeText: 'Nomor WhatsApp',
    hasPasswordInput: false,
    controls: [{ ...HOME_FILTER_CONTROLS[0], kind: 'text', label: 'Nomor WhatsApp', required: true, inputType: 'text' }],
  })
  assert.equal(blocker?.reason, 'profile_incomplete')
  assert.equal(blocker?.handoff, 'profile')
})

test('UAT-045 beranda Dealls (filter pencarian) = off_job_page bila URL lowongan diketahui', () => {
  const noticeText = fixtureText('dealls-home-filters.flat.html')
  const blocked = detectExtensionBlocker({ pageUrl: 'https://dealls.com/', noticeText, controls: HOME_FILTER_CONTROLS, jobUrl: JOB_URL })
  assert.equal(blocked?.reason, 'off_job_page')
  assert.equal(blocked?.handoff, undefined)
  // Tanpa URL lowongan aturan ini tidak menebak.
  assert.equal(detectExtensionBlocker({ pageUrl: 'https://dealls.com/', noticeText, controls: HOME_FILTER_CONTROLS }), null)
})

test('UAT-045 isPortalHomeInsteadOfJob: hanya akar situs yang sama dengan lowongan berpath', () => {
  const job = { external_url: JOB_URL }
  assert.equal(isPortalHomeInsteadOfJob('https://dealls.com/', job), true)
  assert.equal(isPortalHomeInsteadOfJob('https://www.dealls.com/?ref=x', job), true)
  assert.equal(isPortalHomeInsteadOfJob(JOB_URL, job), false)
  assert.equal(isPortalHomeInsteadOfJob('https://dealls.com/onboarding', job), false)
  assert.equal(isPortalHomeInsteadOfJob('https://jobs.lever.co/', job), false, 'host lain bukan urusan aturan ini')
  assert.equal(isPortalHomeInsteadOfJob('https://acme.com/', { external_url: 'https://acme.com/' }), false, 'formulir di akar situs tetap sah')
})

test('UAT-045 plan-form: beranda ditolak off_job_page tanpa AI; daftar membawa handoff signup', async () => {
  let aiCalls = 0
  const planner = new ExtensionPlanner(async () => {
    aiCalls++
    return { model: 'm', text: '{"actions":[]}' }
  }, () => NOW.getTime())
  const store = seedStore()
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const plan = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, ...payload },
    })

  const home = await plan({ pageUrl: 'https://dealls.com/', noticeText: fixtureText('dealls-home-filters.flat.html'), hasPasswordInput: false, controls: HOME_FILTER_CONTROLS })
  assert.equal(home.statusCode, 200, home.body)
  assert.equal(home.json().blocked, 'off_job_page')
  assert.deepEqual(home.json().actions, [])
  assert.equal(home.json().submitControlId, null, 'tidak ada tombol kirim yang boleh ditekan di beranda')

  const signup = await plan({ pageUrl: 'https://dealls.com/onboarding', noticeText: fixtureText('dealls-onboarding-signup.flat.html'), hasPasswordInput: true, controls: [] })
  assert.equal(signup.json().blocked, 'auth_required')
  assert.equal(signup.json().handoff, 'signup')

  const profile = await plan({ pageUrl: 'https://dealls.com/onboarding', noticeText: 'Nomor WhatsApp', hasPasswordInput: false, controls: [{ controlId: 'applify_c_0', kind: 'text', label: 'Nomor WhatsApp', required: true }] })
  assert.equal(profile.json().blocked, 'profile_incomplete')
  assert.equal(profile.json().handoff, 'profile')
  assert.equal(aiCalls, 0)
})

test('UAT-045 report-run menyimpan handoff_kind yang dikenal saja; antrean tetap menunggu', async () => {
  const store = seedStore()
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const report = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/report-run',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, queueJobId: QUEUE_ID, filledCount: 0, ...payload },
    })

  const rep = await report({ pageUrl: 'https://dealls.com/onboarding', outcome: 'awaiting_login', handoffKind: 'signup' })
  assert.equal(rep.statusCode, 200, rep.body)
  assert.equal(store.tables.automation_queue[0].status, 'processing')
  assert.equal(store.tables.application_logs.at(-1).details.handoff_kind, 'signup')

  const bogus = await report({ pageUrl: 'https://dealls.com/onboarding', outcome: 'awaiting_login', handoffKind: 'password=hunter2' })
  assert.equal(bogus.statusCode, 200, bogus.body)
  assert.equal(store.tables.application_logs.at(-1).details.handoff_kind, undefined)
})

test('UAT-045 authorize-submit: beranda portal ditolak page_mismatch, halaman lowongan tidak', async () => {
  const store = seedStore()
  store.tables.automation_queue.length = 0
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const authorize = (pageUrl: string) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/authorize-submit',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, pageUrl, missingRequiredCount: 0 },
    })
  const home = await authorize('https://dealls.com/')
  assert.equal(home.statusCode, 409, home.body)
  assert.equal(home.json().code, 'page_mismatch')
  assert.equal(store.tables.approval_submit_claims.length, 0)
  const onJob = await authorize(JOB_URL)
  assert.notEqual(onJob.json().code, 'page_mismatch', onJob.body)
})
