import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeDb } from './helpers/fakeDb.js'
import {
  EXTENSION_HOST_DOMAINS,
  PUBLIC_ATS_DOMAINS,
  approvalDispatchTarget,
  classifyJobChannel,
  decideApprovalDispatch,
  extractPublicAtsUrl,
  isExtensionUrl,
  isPublicAtsUrl,
  routesToExtension,
} from '../services/apply-channel.js'
import { KNOWN_ATS_DOMAINS, pageMatchesJob } from '../services/page-host.js'
import { companyFromUrl } from '../services/off-portal-extract.js'

/**
 * REQ-059: perutean lamaran Breezy HR, Teamtailor, dan Manatal (careers-page.com). Ketiganya formulir publik tanpa login dan
 * tanpa CAPTCHA terlihat saat dimuat (diperiksa 3 Des 2026, fixture DOM asli di mcp/__tests__/fixtures/teamtailor dan manatal),
 * jadi kanalnya `public_ats`: worker lebih dulu, ekstensi cadangan. URL di bawah adalah URL nyata dari riset dan feed.
 */
const U1 = '11111111-1111-4111-8111-111111111111'

const REAL = {
  teamtailorForm: 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer/applications/new',
  teamtailorJob: 'https://bobobox.teamtailor.com/jobs/8627200-engineering-staff-bobocabin-kawah-ijen-banyuwangi',
  manatalForm: 'https://www.careers-page.com/merdekacoppergold/job/3WR757RW/apply',
  manatalJob: 'https://www.careers-page.com/mamikos/job/5WW994R',
  breezyForm: 'https://kredivo-group.breezy.hr/p/4a02278239ee-android-engineer-sde-2/apply',
  breezyJob: 'https://kredivo-group.breezy.hr/p/4a02278239ee-android-engineer-sde-2',
}

test('REQ-059: Breezy, Teamtailor, dan Manatal diklasifikasi public_ats dan dikerjakan worker lebih dulu', () => {
  for (const [name, platform, url] of [
    ['teamtailor formulir', 'teamtailor', REAL.teamtailorForm],
    ['teamtailor halaman lowongan', 'teamtailor', REAL.teamtailorJob],
    ['manatal formulir', 'manatal', REAL.manatalForm],
    ['manatal halaman lowongan', 'manatal', REAL.manatalJob],
    ['breezy formulir', 'breezy', REAL.breezyForm],
    ['breezy halaman lowongan', 'breezy', REAL.breezyJob],
    // dari URL saja, tanpa label sumber (lowongan dari portal lain atau tautan pribadi)
    ['teamtailor tanpa label', 'other', REAL.teamtailorForm],
    ['manatal tanpa label', 'other', REAL.manatalForm],
    ['breezy tanpa label', 'other', REAL.breezyForm],
  ] as const) {
    const c = classifyJobChannel({ platform_source: platform, external_url: url })
    assert.equal(c.channel, 'public_ats', name)
    assert.equal(c.autoWorkerSupported, true, name)
    assert.equal(c.extensionFirst, undefined, `${name}: bukan ATS ekstensi-dulu (REQ-061)`)
    assert.equal(c.extensionSupported, true, `${name}: ekstensi tetap cadangan`)
    assert.equal(c.manualOnly, false, name)
    assert.equal(routesToExtension(c), false, name)
    assert.equal(approvalDispatchTarget(c), 'worker', name)
    assert.equal(c.applyUrl, url, name)
  }
})

test('REQ-059: lowongan dari adapter (platform_source dan apply_url) langsung public_ats', () => {
  // external_url yang disimpan job-ingest adalah apply_url adapter.
  const tt = classifyJobChannel({ platform_source: 'teamtailor', external_url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new' })
  assert.deepEqual([tt.channel, tt.platform, tt.autoWorkerSupported], ['public_ats', 'teamtailor', true])
  const mn = classifyJobChannel({ platform_source: 'manatal', external_url: 'https://www.careers-page.com/mamikos/job/5WW994R/apply' })
  assert.deepEqual([mn.channel, mn.platform, mn.autoWorkerSupported], ['public_ats', 'manatal', true])
})

test('REQ-059: domain terdaftar sebagai ATS publik dan host ekstensi; host mirip ditolak', () => {
  for (const d of ['teamtailor.com', 'careers-page.com', 'breezy.hr']) {
    assert.ok((PUBLIC_ATS_DOMAINS as readonly string[]).includes(d), `${d} di PUBLIC_ATS_DOMAINS`)
    assert.ok(KNOWN_ATS_DOMAINS.includes(d), `${d} di KNOWN_ATS_DOMAINS`)
    assert.ok(EXTENSION_HOST_DOMAINS.includes(d), `${d} di EXTENSION_HOST_DOMAINS`)
  }
  assert.equal(isPublicAtsUrl('https://www.careers-page.com/mamikos/job/5WW994R'), true)
  assert.equal(isPublicAtsUrl('https://acme.teamtailor.com/jobs/1-x'), true)
  assert.equal(isExtensionUrl('https://www.careers-page.com/mamikos/job/5WW994R/apply'), true)
  for (const bad of [
    'https://careers-page.com.evil.example/mamikos/job/5WW994R',
    'https://notcareers-page.com/mamikos/job/5WW994R',
    'https://teamtailor.com.evil.example/jobs/1-x',
    'https://evil.example/?u=https://www.careers-page.com/mamikos/job/5WW994R',
  ]) {
    assert.equal(isPublicAtsUrl(bad), false, bad)
    assert.equal(isExtensionUrl(bad), false, bad)
    assert.equal(classifyJobChannel({ platform_source: 'other', external_url: bad }).channel, 'external_web', bad)
  }
})

test('REQ-059: tautan Teamtailor atau Manatal di deskripsi lowongan portal lain dinaikkan ke kanal ATS publik', () => {
  assert.equal(extractPublicAtsUrl(`Lamar di ${REAL.manatalJob}/apply sebelum akhir bulan.`), `${REAL.manatalJob}/apply`)
  const c = classifyJobChannel({
    platform_source: 'dealls',
    external_url: 'https://dealls.com/loker/x~pt-contoh',
    description: `Daftar lewat ${REAL.teamtailorJob} ya`,
  })
  assert.equal(c.channel, 'public_ats')
  assert.equal(c.resolvedApplyUrl, REAL.teamtailorJob)
})

test('REQ-059: setelah worker tertahan CAPTCHA (mis. tantangan AWS WAF Manatal) persetujuan berikutnya dialihkan ke ekstensi', async () => {
  const jobs = [
    { id: 'j-tt', platform_source: 'teamtailor', external_url: REAL.teamtailorForm, visibility: 'public', title: 'Senior Frontend Developer', company: 'SDG' },
    { id: 'j-mn', platform_source: 'manatal', external_url: REAL.manatalForm, visibility: 'public', title: 'Application Developer', company: 'Merdeka' },
    { id: 'j-bz', platform_source: 'breezy', external_url: REAL.breezyForm, visibility: 'public', title: 'Android Engineer', company: 'Kredivo' },
  ]
  for (const job of jobs) {
    const clean = new FakeDb({ jobs: [job], application_logs: [] })
    assert.equal(await decideApprovalDispatch(clean as any, U1, job.id), 'worker', `${job.platform_source}: awal ke worker`)
    const blocked = new FakeDb({
      jobs: [job],
      application_logs: [{ user_id: U1, job_id: job.id, details: { reason: 'captcha_blocked' }, created_at: new Date().toISOString() }],
    })
    assert.equal(await decideApprovalDispatch(blocked as any, U1, job.id), 'extension', `${job.platform_source}: sesudah CAPTCHA ke ekstensi`)
  }
})

test('REQ-059: halaman formulir yang dibuka ekstensi cocok dengan lowongannya (Teamtailor, Manatal, Breezy)', () => {
  const tt = { platform_source: 'teamtailor', external_url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new' }
  assert.equal(pageMatchesJob('https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new', tt).ok, true)
  // ATS per-subdomain: perusahaan lain di teamtailor.com bukan lowongan yang sama.
  assert.equal(pageMatchesJob('https://bobobox.teamtailor.com/jobs/8502177-x/applications/new', tt).ok, false)
  const mn = { platform_source: 'manatal', external_url: 'https://www.careers-page.com/mamikos/job/5WW994R/apply' }
  assert.equal(pageMatchesJob('https://www.careers-page.com/mamikos/job/5WW994R/apply', mn).ok, true)
  assert.equal(pageMatchesJob('https://www.careers-page.com/mamikos/job/5WW994R', mn).ok, true)
  assert.equal(pageMatchesJob('https://evil.example/mamikos/job/5WW994R/apply', mn).ok, false)
})

test('REQ-059: nama perusahaan dari URL careers-page.com diambil dari slug di path', () => {
  assert.equal(companyFromUrl('https://www.careers-page.com/pt-diksha-teknologi-indonesia/job/QX654XYR'), 'Pt Diksha Teknologi Indonesia')
  assert.equal(companyFromUrl('https://www.careers-page.com/mamikos/job/5WW994R/apply'), 'Mamikos')
})
