// FILE TES: tests/apply-channel-req059.test.ts. Menguji perutean kanal lamaran untuk Breezy HR, Teamtailor, dan Manatal (careers-page.com): services/apply-channel.ts (classifyJobChannel, approvalDispatchTarget,
// decideApprovalDispatch, extractPublicAtsUrl, isPublicAtsUrl, isExtensionUrl, routesToExtension), services/page-host.ts (pageMatchesJob, KNOWN_ATS_DOMAINS), services/off-portal-extract.ts (companyFromUrl).
// Jenis: tes unit/integrasi tanpa jaringan; URL nyata dari riset, FakeDb untuk keputusan dispatch. Cara menjalankan: `npx tsx --test tests/apply-channel-req059.test.ts`.
// Konsep: kanal public_ats = formulir publik tanpa login; worker mengerjakannya lebih dulu, ekstensi Chrome menjadi cadangan bila worker tertahan CAPTCHA. Padanan Laravel: pemilih queue/handler berdasarkan jenis job.
import { test } from 'node:test'  // test: pendaftar kasus uji
import assert from 'node:assert/strict'  // assert strict
import { FakeDb } from './helpers/fakeDb.js'  // DB palsu
import {  // fungsi dan daftar domain kanal yang diuji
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
import { KNOWN_ATS_DOMAINS, pageMatchesJob } from '../services/page-host.js'  // daftar domain ATS dan pemeriksa kecocokan halaman dengan lowongan
import { companyFromUrl } from '../services/off-portal-extract.js'  // pengambil nama perusahaan dari URL

/**
 * REQ-059: perutean lamaran Breezy HR, Teamtailor, dan Manatal (careers-page.com). Ketiganya formulir publik tanpa login dan
 * tanpa CAPTCHA terlihat saat dimuat (diperiksa 3 Des 2026, fixture DOM asli di mcp/__tests__/fixtures/teamtailor dan manatal),
 * jadi kanalnya `public_ats`: worker lebih dulu, ekstensi cadangan. URL di bawah adalah URL nyata dari riset dan feed.
 */
const U1 = '11111111-1111-4111-8111-111111111111'  // id pengguna uji

const REAL = {  // URL nyata untuk tiap platform: formulir dan halaman lowongan
  teamtailorForm: 'https://sdg.teamtailor.com/jobs/8791378-senior-frontend-developer/applications/new',
  teamtailorJob: 'https://bobobox.teamtailor.com/jobs/8627200-engineering-staff-bobocabin-kawah-ijen-banyuwangi',
  manatalForm: 'https://www.careers-page.com/merdekacoppergold/job/3WR757RW/apply',
  manatalJob: 'https://www.careers-page.com/mamikos/job/5WW994R',
  breezyForm: 'https://kredivo-group.breezy.hr/p/4a02278239ee-android-engineer-sde-2/apply',
  breezyJob: 'https://kredivo-group.breezy.hr/p/4a02278239ee-android-engineer-sde-2',
}

// Kasus: Breezy, Teamtailor, dan Manatal diklasifikasi public_ats dan dikerjakan worker lebih dulu, baik dengan label sumber maupun dari URL saja.
test('REQ-059: Breezy, Teamtailor, dan Manatal diklasifikasi public_ats dan dikerjakan worker lebih dulu', () => {
  for (const [name, platform, url] of [  // daftar kasus: nama, label platform, URL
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
    const c = classifyJobChannel({ platform_source: platform, external_url: url })  // klasifikasikan
    assert.equal(c.channel, 'public_ats', name)  // kanal ATS publik
    assert.equal(c.autoWorkerSupported, true, name)  // worker otomatis didukung
    assert.equal(c.extensionFirst, undefined, `${name}: bukan ATS ekstensi-dulu (REQ-061)`)  // bukan ATS ekstensi-dulu
    assert.equal(c.extensionSupported, true, `${name}: ekstensi tetap cadangan`)  // ekstensi tetap cadangan
    assert.equal(c.manualOnly, false, name)  // bukan manual saja
    assert.equal(routesToExtension(c), false, name)  // tidak langsung ke ekstensi
    assert.equal(approvalDispatchTarget(c), 'worker', name)  // target dispatch worker
    assert.equal(c.applyUrl, url, name)  // URL lamar dipertahankan
  }
})

// Kasus: lowongan dari adapter (platform_source dan apply_url) langsung public_ats.
test('REQ-059: lowongan dari adapter (platform_source dan apply_url) langsung public_ats', () => {
  // external_url yang disimpan job-ingest adalah apply_url adapter.
  const tt = classifyJobChannel({ platform_source: 'teamtailor', external_url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new' })  // Teamtailor
  assert.deepEqual([tt.channel, tt.platform, tt.autoWorkerSupported], ['public_ats', 'teamtailor', true])  // kanal, platform, dukungan worker
  const mn = classifyJobChannel({ platform_source: 'manatal', external_url: 'https://www.careers-page.com/mamikos/job/5WW994R/apply' })  // Manatal
  assert.deepEqual([mn.channel, mn.platform, mn.autoWorkerSupported], ['public_ats', 'manatal', true])  // kanal, platform, dukungan worker
})

// Kasus: domain terdaftar sebagai ATS publik dan host ekstensi; host mirip (suffix palsu, query berisi URL) ditolak.
test('REQ-059: domain terdaftar sebagai ATS publik dan host ekstensi; host mirip ditolak', () => {
  for (const d of ['teamtailor.com', 'careers-page.com', 'breezy.hr']) {  // tiga domain
    assert.ok((PUBLIC_ATS_DOMAINS as readonly string[]).includes(d), `${d} di PUBLIC_ATS_DOMAINS`)  // ada di daftar ATS publik
    assert.ok(KNOWN_ATS_DOMAINS.includes(d), `${d} di KNOWN_ATS_DOMAINS`)  // ada di daftar ATS dikenal
    assert.ok(EXTENSION_HOST_DOMAINS.includes(d), `${d} di EXTENSION_HOST_DOMAINS`)  // ada di host ekstensi
  }
  assert.equal(isPublicAtsUrl('https://www.careers-page.com/mamikos/job/5WW994R'), true)  // URL Manatal sah
  assert.equal(isPublicAtsUrl('https://acme.teamtailor.com/jobs/1-x'), true)  // subdomain Teamtailor sah
  assert.equal(isExtensionUrl('https://www.careers-page.com/mamikos/job/5WW994R/apply'), true)  // URL ekstensi sah
  for (const bad of [  // URL palsu yang meniru domain
    'https://careers-page.com.evil.example/mamikos/job/5WW994R',
    'https://notcareers-page.com/mamikos/job/5WW994R',
    'https://teamtailor.com.evil.example/jobs/1-x',
    'https://evil.example/?u=https://www.careers-page.com/mamikos/job/5WW994R',
  ]) {
    assert.equal(isPublicAtsUrl(bad), false, bad)  // bukan ATS publik
    assert.equal(isExtensionUrl(bad), false, bad)  // bukan URL ekstensi
    assert.equal(classifyJobChannel({ platform_source: 'other', external_url: bad }).channel, 'external_web', bad)  // diklasifikasi external_web
  }
})

// Kasus: tautan Teamtailor atau Manatal di deskripsi lowongan portal lain dinaikkan ke kanal ATS publik.
test('REQ-059: tautan Teamtailor atau Manatal di deskripsi lowongan portal lain dinaikkan ke kanal ATS publik', () => {
  assert.equal(extractPublicAtsUrl(`Lamar di ${REAL.manatalJob}/apply sebelum akhir bulan.`), `${REAL.manatalJob}/apply`)  // ekstrak tautan dari teks deskripsi
  const c = classifyJobChannel({  // lowongan Dealls
    platform_source: 'dealls',
    external_url: 'https://dealls.com/loker/x~pt-contoh',
    description: `Daftar lewat ${REAL.teamtailorJob} ya`,
  })  // deskripsi menyebut tautan Teamtailor
  assert.equal(c.channel, 'public_ats')  // kanal naik ke ATS publik
  assert.equal(c.resolvedApplyUrl, REAL.teamtailorJob)  // URL lamar hasil resolusi
})

// Kasus: setelah worker tertahan CAPTCHA (misalnya tantangan AWS WAF Manatal) persetujuan berikutnya dialihkan ke ekstensi.
test('REQ-059: setelah worker tertahan CAPTCHA (mis. tantangan AWS WAF Manatal) persetujuan berikutnya dialihkan ke ekstensi', async () => {
  const jobs = [  // tiga lowongan uji
    { id: 'j-tt', platform_source: 'teamtailor', external_url: REAL.teamtailorForm, visibility: 'public', title: 'Senior Frontend Developer', company: 'SDG' },
    { id: 'j-mn', platform_source: 'manatal', external_url: REAL.manatalForm, visibility: 'public', title: 'Application Developer', company: 'Merdeka' },
    { id: 'j-bz', platform_source: 'breezy', external_url: REAL.breezyForm, visibility: 'public', title: 'Android Engineer', company: 'Kredivo' },
  ]
  for (const job of jobs) {  // untuk tiap lowongan
    const clean = new FakeDb({ jobs: [job], application_logs: [] })  // DB tanpa log
    assert.equal(await decideApprovalDispatch(clean as any, U1, job.id), 'worker', `${job.platform_source}: awal ke worker`)  // awalnya ke worker
    const blocked = new FakeDb({  // DB dengan log captcha_blocked
      jobs: [job],
      application_logs: [{ user_id: U1, job_id: job.id, details: { reason: 'captcha_blocked' }, created_at: new Date().toISOString() }],
    })
    assert.equal(await decideApprovalDispatch(blocked as any, U1, job.id), 'extension', `${job.platform_source}: sesudah CAPTCHA ke ekstensi`)  // sesudah CAPTCHA: ke ekstensi
  }
})

// Kasus: halaman formulir yang dibuka ekstensi cocok dengan lowongannya; ATS per subdomain tidak boleh tertukar.
test('REQ-059: halaman formulir yang dibuka ekstensi cocok dengan lowongannya (Teamtailor, Manatal, Breezy)', () => {
  const tt = { platform_source: 'teamtailor', external_url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new' }  // lowongan Teamtailor SDG
  assert.equal(pageMatchesJob('https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new', tt).ok, true)  // halaman sama: cocok
  // ATS per-subdomain: perusahaan lain di teamtailor.com bukan lowongan yang sama.
  assert.equal(pageMatchesJob('https://bobobox.teamtailor.com/jobs/8502177-x/applications/new', tt).ok, false)  // perusahaan lain di teamtailor.com: tidak cocok
  const mn = { platform_source: 'manatal', external_url: 'https://www.careers-page.com/mamikos/job/5WW994R/apply' }  // lowongan Manatal
  assert.equal(pageMatchesJob('https://www.careers-page.com/mamikos/job/5WW994R/apply', mn).ok, true)  // halaman apply: cocok
  assert.equal(pageMatchesJob('https://www.careers-page.com/mamikos/job/5WW994R', mn).ok, true)  // halaman lowongan tanpa apply: cocok
  assert.equal(pageMatchesJob('https://evil.example/mamikos/job/5WW994R/apply', mn).ok, false)  // host palsu: tidak cocok
})

// Kasus: nama perusahaan dari URL careers-page.com diambil dari slug di path.
test('REQ-059: nama perusahaan dari URL careers-page.com diambil dari slug di path', () => {
  assert.equal(companyFromUrl('https://www.careers-page.com/pt-diksha-teknologi-indonesia/job/QX654XYR'), 'Pt Diksha Teknologi Indonesia')  // slug panjang menjadi judul
  assert.equal(companyFromUrl('https://www.careers-page.com/mamikos/job/5WW994R/apply'), 'Mamikos')  // slug pendek
})
