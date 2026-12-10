// Tes unit dan integrasi untuk deteksi penghalang halaman portal oleh ekstensi (detectExtensionBlocker, isPortalHomeInsteadOfJob) dan route plan-form, report-run, authorize-submit pada portal Dealls.
// Aturan: halaman pendaftaran atau masuk berarti auth_required, halaman profil belum lengkap berarti profile_incomplete, beranda portal (bukan halaman lowongan) berarti off_job_page, dan modal lamar tamu tetap formulir biasa. Teks halaman dari fixture HTML (tidak diubah).
// Model AI dipalsukan dengan penghitung panggilan; database dengan seedStore. Padanan Laravel: feature test dengan fixture HTML. Jalankan dengan npx tsx --test pada berkas tes ini.
/**
 * UAT-045 / REQ-040 Fase 1: tembok akun portal (daftar, login, lengkapi profil) dan beranda portal.
 *
 * Data asli: run ekstensi responden 3 Des 2026 di Dealls "The Ten List – Partner Manager / Business Development (Bali)".
 * Fixture DOM `tests/fixtures/dealls-uat045/*.flat.html` diambil dari dealls.com pada 3 Des 2026 tanpa sesi, tanpa mengetik.
 * Teks halaman dibentuk seperti `noticeText` ekstensi (teks formulir + teks halaman, spasi dirapatkan).
 */
import test from 'node:test'
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import { dirname, join } from 'node:path'  // Impor dirname, join dari node:path
import { detectExtensionBlocker, ExtensionPlanner } from '../services/extension-planner.js'  // Impor detectExtensionBlocker, ExtensionPlanner dari ../services/extension-planner.js
import { isPortalHomeInsteadOfJob } from '../services/page-host.js'  // Impor isPortalHomeInsteadOfJob dari ../services/page-host.js
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const here = dirname(fileURLToPath(import.meta.url))  // Folder tes saat ini
const fixtureText = (name: string): string =>  // Pembaca fixture HTML sebagai teks
  readFileSync(join(here, 'fixtures', 'dealls-uat045', name), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

const JOB_URL = 'https://dealls.com/loker/partner-manager-business-development-bali~the-ten-list'  // Konstanta data uji JOB_URL
const NOW = new Date('2026-12-03T09:20:00Z')  // Waktu acuan tetap
const FUTURE = new Date(Date.now() + 7 * 24 * 3600_000).toISOString()  // Kedaluwarsa tujuh hari lagi
const JOB_ID = '22222222-2222-4222-8222-222222222245'  // Konstanta data uji JOB_ID
const APPROVAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0045'  // Konstanta data uji APPROVAL_ID
const QUEUE_ID = 'bbbbbbbb-2222-4222-8222-222222220045'  // Konstanta data uji QUEUE_ID

// Label filter beranda persis seperti run produksi 3 Des 2026 09:23 UTC (antrean 1371a698).
const HOME_FILTER_CONTROLS = ['Level', 'Jenis', 'Tipe', 'Benefit', 'Lokasi', 'Gaji', 'Industri', 'Urutkan'].map((label, i) => ({
  controlId: `applify_c_${i + 1}`,  // Field controlId pada data uji
  kind: 'select',  // Field kind pada data uji
  label,
  groupLabel: '',  // Field groupLabel pada data uji
  name: '',  // Field name pada data uji
  placeholder: '',  // Field placeholder pada data uji
  inputType: 'search',  // Field inputType pada data uji
  required: false,  // Field required pada data uji
  options: [],  // Field options pada data uji
  currentValue: '',  // Field currentValue pada data uji
}))

// Menyiapkan database palsu untuk skenario handoff
function seedStore() {
  return makeExtensionTestDb({
    jobs: [
      {
        id: JOB_ID,  // Field id pada data uji
        title: 'Partner Manager / Business Development (Bali)',  // Field title pada data uji
        company: 'The Ten List',  // Field company pada data uji
        platform_source: 'dealls',  // Field platform_source pada data uji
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

// Tes: /onboarding tanpa sesi (password dan Confirm Password) menghasilkan auth_required jenis signup
test('UAT-045 /onboarding tanpa sesi (password + Confirm Password) = auth_required jenis signup', () => {
  const blocker = detectExtensionBlocker({  // Deteksi penghalang
    pageUrl: 'https://dealls.com/onboarding',
    noticeText: fixtureText('dealls-onboarding-signup.flat.html'),
    hasPasswordInput: true,
    controls: [],
  })
  assert.equal(blocker?.reason, 'auth_required')  // Cek: blocker?.reason sama dengan 'auth_required'
  assert.equal(blocker?.handoff, 'signup')  // Cek: blocker?.handoff sama dengan 'signup'
  assert.match(blocker?.note ?? '', /tidak mengetik atau menyimpan password/)  // Cek: blocker?.note ?? '' cocok dengan pola /tidak mengetik atau menyimpan password/
})

// Tes: modal lamar yang berganti ke Sign In menghasilkan auth_required jenis login
test('UAT-045 modal lamar yang berganti ke Sign In (tautan "Daftar" saja) = auth_required jenis login', () => {
  const text = fixtureText('dealls-easyapply-signin.flat.html')  // Teks halaman dari fixture
  assert.match(text, /Daftar/, 'fixture asli memuat tautan Daftar, tetapi itu bukan formulir daftar')  // Cek: text cocok dengan pola /Daftar/ (fixture asli memuat tautan Daftar, tetapi itu bukan formulir daftar)
  const blocker = detectExtensionBlocker({ pageUrl: JOB_URL, noticeText: text, hasPasswordInput: true, controls: [] })  // Deteksi penghalang
  assert.equal(blocker?.reason, 'auth_required')  // Cek: blocker?.reason sama dengan 'auth_required'
  assert.equal(blocker?.handoff, 'login')  // Cek: blocker?.handoff sama dengan 'login'
})

// Tes: Step 1 modal lamar tamu (tanpa password) tetap formulir lamaran biasa
test('UAT-045 Step 1 modal lamar tamu (tanpa password) tetap formulir lamaran biasa', () => {
  const blocker = detectExtensionBlocker({  // Deteksi penghalang
    pageUrl: JOB_URL,
    noticeText: fixtureText('dealls-easyapply-guest-step1.flat.html'),
    hasPasswordInput: false,
    controls: HOME_FILTER_CONTROLS.slice(0, 2),
    jobUrl: JOB_URL,
  })
  assert.equal(blocker, null)  // Cek: blocker sama dengan null
})

// Tes: /onboarding dengan sesi (Nomor WhatsApp, tanpa password) menghasilkan profile_incomplete
test('UAT-045 /onboarding dengan sesi (Nomor WhatsApp, tanpa password) = profile_incomplete, bukan formulir lamaran', () => {
  // Bentuk run produksi 09:21 UTC (antrean 44032574): satu kolom wajib "Nomor WhatsApp" di https://dealls.com/onboarding.
  const blocker = detectExtensionBlocker({
    pageUrl: 'https://dealls.com/onboarding',
    noticeText: 'Nomor WhatsApp',
    hasPasswordInput: false,
    controls: [{ ...HOME_FILTER_CONTROLS[0], kind: 'text', label: 'Nomor WhatsApp', required: true, inputType: 'text' }],
  })
  assert.equal(blocker?.reason, 'profile_incomplete')  // Cek: blocker?.reason sama dengan 'profile_incomplete'
  assert.equal(blocker?.handoff, 'profile')  // Cek: blocker?.handoff sama dengan 'profile'
})

// Tes: beranda Dealls (filter pencarian) menghasilkan off_job_page bila URL lowongan diketahui
test('UAT-045 beranda Dealls (filter pencarian) = off_job_page bila URL lowongan diketahui', () => {
  const noticeText = fixtureText('dealls-home-filters.flat.html')  // Teks halaman dari fixture
  const blocked = detectExtensionBlocker({ pageUrl: 'https://dealls.com/', noticeText, controls: HOME_FILTER_CONTROLS, jobUrl: JOB_URL })  // Deteksi penghalang
  assert.equal(blocked?.reason, 'off_job_page')  // Cek: blocked?.reason sama dengan 'off_job_page'
  assert.equal(blocked?.handoff, undefined)  // Cek: blocked?.handoff sama dengan undefined
  // Tanpa URL lowongan aturan ini tidak menebak.
  assert.equal(detectExtensionBlocker({ pageUrl: 'https://dealls.com/', noticeText, controls: HOME_FILTER_CONTROLS }), null)
})

// Tes: isPortalHomeInsteadOfJob hanya untuk akar situs yang sama dengan lowongan berpath
test('UAT-045 isPortalHomeInsteadOfJob: hanya akar situs yang sama dengan lowongan berpath', () => {
  const job = { external_url: JOB_URL }  // Lowongan uji
  assert.equal(isPortalHomeInsteadOfJob('https://dealls.com/', job), true)  // Cek: isPortalHomeInsteadOfJob('https://dealls.com/', job) sama dengan true
  assert.equal(isPortalHomeInsteadOfJob('https://www.dealls.com/?ref=x', job), true)  // Cek: isPortalHomeInsteadOfJob('https://www.dealls.com/?ref=x', job) sama dengan true
  assert.equal(isPortalHomeInsteadOfJob(JOB_URL, job), false)  // Cek: isPortalHomeInsteadOfJob(JOB_URL, job) sama dengan false
  assert.equal(isPortalHomeInsteadOfJob('https://dealls.com/onboarding', job), false)  // Cek: isPortalHomeInsteadOfJob('https://dealls.com/onboarding', job) sama dengan false
  assert.equal(isPortalHomeInsteadOfJob('https://jobs.lever.co/', job), false, 'host lain bukan urusan aturan ini')  // Cek: isPortalHomeInsteadOfJob('https://jobs.lever.co/', job) sama dengan false (host lain bukan urusan aturan ini)
  assert.equal(isPortalHomeInsteadOfJob('https://acme.com/', { external_url: 'https://acme.com/' }), false, 'formulir di akar situs tetap sah')  // Cek: formulir di akar situs tetap sah
})

// Tes: plan-form menolak beranda (off_job_page) tanpa AI; pendaftaran membawa handoff signup
test('UAT-045 plan-form: beranda ditolak off_job_page tanpa AI; daftar membawa handoff signup', async () => {
  let aiCalls = 0  // Penghitung panggilan AI
  const planner = new ExtensionPlanner(async () => {  // Planner dengan model palsu yang menambah penghitung
    aiCalls++
    return { model: 'm', text: '{"actions":[]}' }
  }, () => NOW.getTime())
  const store = seedStore()  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()  // Token ekstensi
  const plan = (payload: Record<string, unknown>) =>  // Pembantu: minta plan-form
    app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, ...payload },
    })

  const home = await plan({ pageUrl: 'https://dealls.com/', noticeText: fixtureText('dealls-home-filters.flat.html'), hasPasswordInput: false, controls: HOME_FILTER_CONTROLS })  // Beranda
  assert.equal(home.statusCode, 200, home.body)  // Cek: home.statusCode sama dengan 200
  assert.equal(home.json().blocked, 'off_job_page')  // Cek: home.json().blocked sama dengan 'off_job_page'
  assert.deepEqual(home.json().actions, [])  // Cek: home.json().actions berisi sama persis dengan []
  assert.equal(home.json().submitControlId, null, 'tidak ada tombol kirim yang boleh ditekan di beranda')  // Cek: home.json().submitControlId sama dengan null (tidak ada tombol kirim yang boleh ditekan di beranda)

  const signup = await plan({ pageUrl: 'https://dealls.com/onboarding', noticeText: fixtureText('dealls-onboarding-signup.flat.html'), hasPasswordInput: true, controls: [] })  // Halaman pendaftaran
  assert.equal(signup.json().blocked, 'auth_required')  // Cek: signup.json().blocked sama dengan 'auth_required'
  assert.equal(signup.json().handoff, 'signup')  // Cek: signup.json().handoff sama dengan 'signup'

  const profile = await plan({ pageUrl: 'https://dealls.com/onboarding', noticeText: 'Nomor WhatsApp', hasPasswordInput: false, controls: [{ controlId: 'applify_c_0', kind: 'text', label: 'Nomor WhatsApp', required: true }] })  // Halaman profil
  assert.equal(profile.json().blocked, 'profile_incomplete')  // Cek: profile.json().blocked sama dengan 'profile_incomplete'
  assert.equal(profile.json().handoff, 'profile')  // Cek: profile.json().handoff sama dengan 'profile'
  assert.equal(aiCalls, 0)  // Cek: aiCalls sama dengan 0
})

// Tes: report-run menyimpan handoff_kind yang dikenal saja; antrean tetap menunggu
test('UAT-045 report-run menyimpan handoff_kind yang dikenal saja; antrean tetap menunggu', async () => {
  const store = seedStore()  // Siapkan database palsu di memori
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()  // Token ekstensi
  const report = (payload: Record<string, unknown>) =>  // Pembantu: kirim report-run
    app.inject({
      method: 'POST',
      url: '/api/extension/report-run',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, queueJobId: QUEUE_ID, filledCount: 0, ...payload },
    })

  const rep = await report({ pageUrl: 'https://dealls.com/onboarding', outcome: 'awaiting_login', handoffKind: 'signup' })  // Laporan dengan handoff dikenal
  assert.equal(rep.statusCode, 200, rep.body)  // Cek: rep.statusCode sama dengan 200
  assert.equal(store.tables.automation_queue[0].status, 'processing')  // Cek: store.tables.automation_queue[0].status sama dengan 'processing'
  assert.equal(store.tables.application_logs.at(-1).details.handoff_kind, 'signup')  // Cek: store.tables.application_logs.at(-1).details.handoff_kind sama dengan 'signup'

  const bogus = await report({ pageUrl: 'https://dealls.com/onboarding', outcome: 'awaiting_login', handoffKind: 'password=hunter2' })  // Laporan dengan handoff tidak dikenal
  assert.equal(bogus.statusCode, 200, bogus.body)  // Cek: bogus.statusCode sama dengan 200
  assert.equal(store.tables.application_logs.at(-1).details.handoff_kind, undefined)  // Cek: store.tables.application_logs.at(-1).details.handoff_kind sama dengan undefined
})

// Tes: authorize-submit menolak beranda portal dengan page_mismatch, halaman lowongan tidak
test('UAT-045 authorize-submit: beranda portal ditolak page_mismatch, halaman lowongan tidak', async () => {
  const store = seedStore()  // Siapkan database palsu di memori
  store.tables.automation_queue.length = 0
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()  // Token ekstensi
  const authorize = (pageUrl: string) =>  // Pembantu: kirim authorize-submit
    app.inject({
      method: 'POST',
      url: '/api/extension/authorize-submit',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL_ID, jobId: JOB_ID, pageUrl, missingRequiredCount: 0 },
    })
  const home = await authorize('https://dealls.com/')  // Dari beranda
  assert.equal(home.statusCode, 409, home.body)  // Cek: home.statusCode sama dengan 409
  assert.equal(home.json().code, 'page_mismatch')  // Cek: home.json().code sama dengan 'page_mismatch'
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
  const onJob = await authorize(JOB_URL)  // Dari halaman lowongan
  assert.notEqual(onJob.json().code, 'page_mismatch', onJob.body)  // Cek: onJob.json().code tidak sama dengan 'page_mismatch'
})
