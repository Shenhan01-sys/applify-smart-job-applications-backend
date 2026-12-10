// Tes unit untuk services/page-host.ts: pemeriksa apakah halaman formulir yang dibuka ekstensi/worker memang milik lowongan yang dimaksud.
// Jenis: unit murni, tanpa jaringan. Jalankan: npx tsx --test tests/page-host.test.ts
// Latar: mencegah pengisian data pribadi di situs tiruan (host mirip). Padanan Laravel: tes aturan validasi domain/URL dengan data provider berisi banyak URL.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { PUBLIC_ATS_DOMAINS } from '../services/apply-channel.js'  // daftar domain ATS publik dari layanan kanal lamaran
import { isKnownAtsHostname, KNOWN_ATS_DOMAINS, pageMatchesJob, registrableDomain } from '../services/page-host.js'  // isKnownAtsHostname: apakah host ATS dikenal; pageMatchesJob: apakah halaman cocok dengan lowongan; registrableDomain: domain induk

// Perilaku: registrableDomain mengambil domain induk: dua label, ccTLD bertingkat (co.id), hosting bersama (vercel.app), dan IP.
test('registrableDomain: dua label, ccTLD tingkat dua, hosting bersama, IP', () => {
  assert.equal(registrableDomain('careers.acme.com'), 'acme.com')  // careers.acme.com jadi acme.com
  assert.equal(registrableDomain('WWW.Acme.com.'), 'acme.com')  // huruf besar, www, dan titik akhir dibuang
  assert.equal(registrableDomain('apply.acme.co.id'), 'acme.co.id')  // co.id dihitung sebagai satu akhiran
  assert.equal(registrableDomain('acme.co.id'), 'acme.co.id')
  assert.equal(registrableDomain('acme.vercel.app'), 'acme.vercel.app')  // hosting bersama: subdomain tenant tetap utuh
  assert.equal(registrableDomain('www.acme.vercel.app'), 'acme.vercel.app')
  assert.equal(registrableDomain('evil.vercel.app'), 'evil.vercel.app')  // tenant lain tidak digabung
  assert.equal(registrableDomain('127.0.0.1'), '127.0.0.1')  // IP dikembalikan apa adanya
  assert.equal(registrableDomain('localhost'), 'localhost')
})

// Perilaku: KNOWN_ATS_DOMAINS memuat semua PUBLIC_ATS_DOMAINS dan daftar worker; pencocokan host ketat (bukan sekadar mengandung).
test('KNOWN_ATS_DOMAINS memuat semua PUBLIC_ATS_DOMAINS dan daftar worker (pageGuard KNOWN_ATS_HOSTS)', () => {
  for (const d of PUBLIC_ATS_DOMAINS) assert.ok(KNOWN_ATS_DOMAINS.includes(d), d)  // setiap domain publik harus ada di daftar dikenal
  for (const d of ['greenhouse.io', 'lever.co', 'ashbyhq.com', 'myworkdayjobs.com', 'jobvite.com', 'icims.com', 'freshteam.com']) {
    assert.ok(KNOWN_ATS_DOMAINS.includes(d), d)
  }
  assert.equal(isKnownAtsHostname('boards.greenhouse.io'), true)  // boards.greenhouse.io dikenal
  assert.equal(isKnownAtsHostname('greenhouse.io.evil.example'), false)  // greenhouse.io.evil.example bukan ATS
  assert.equal(isKnownAtsHostname('notgreenhouse.io'), false)  // notgreenhouse.io bukan ATS
})

// Pembantu: bangun baris lowongan palsu dengan external_url tertentu.
const job = (external_url: string | null, extra: Record<string, unknown> = {}) => ({ id: 'j', platform_source: 'web', external_url, ...extra })

// Perilaku: host sama persis (abaikan www), domain terdaftar sama, dan host berbeda.
test('pageMatchesJob: host sama persis (abaikan www), domain terdaftar sama, dan host berbeda', () => {
  const j = job('https://careers.acme.com/jobs/1')  // lowongan di careers.acme.com
  assert.deepEqual(pageMatchesJob('https://careers.acme.com/jobs/1/apply', j), { ok: true, rule: 'same_host' })  // host sama, path beda: ok
  assert.deepEqual(pageMatchesJob('https://www.careers.acme.com/x', j), { ok: true, rule: 'same_host' })
  assert.deepEqual(pageMatchesJob('https://apply.acme.com/form', j), { ok: true, rule: 'same_site' })  // subdomain lain pada domain yang sama: ok (same_site)
  assert.equal(pageMatchesJob('https://acme.com.evil.example/', j).ok, false)  // domain palsu yang memuat nama acme.com: ditolak
  assert.equal(pageMatchesJob('https://evilacme.com/', j).ok, false)  // domain mirip evilacme.com: ditolak
  assert.equal(pageMatchesJob('https://other.com/', j).ok, false)  // domain lain: ditolak
  assert.equal(pageMatchesJob('ftp://careers.acme.com/', j).ok, false)  // skema ftp ditolak
  assert.equal(pageMatchesJob('javascript:alert(1)', j).ok, false)  // skema javascript ditolak
})

// Perilaku: hosting bersama (vercel.app) tidak dianggap satu situs.
test('pageMatchesJob: hosting bersama tidak dianggap satu situs', () => {
  const j = job('https://acme.vercel.app/jobs/1')
  assert.equal(pageMatchesJob('https://acme.vercel.app/apply', j).ok, true)  // tenant yang sama: ok
  assert.equal(pageMatchesJob('https://evil.vercel.app/apply', j).ok, false)  // tenant lain di hosting yang sama: ditolak
})

// Perilaku: lowongan dari agregator (non-ATS) boleh menuju host ATS yang dikenal.
test('pageMatchesJob: lowongan non-ATS boleh menuju host ATS yang dikenal', () => {
  const agg = job('https://www.kalibrr.com/c/acme/jobs/1')  // lowongan dari Kalibrr
  assert.deepEqual(pageMatchesJob('https://boards.greenhouse.io/acme/jobs/1', agg), { ok: true, rule: 'known_ats' })
  assert.deepEqual(pageMatchesJob('https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1', agg), { ok: true, rule: 'known_ats' })
  assert.equal(pageMatchesJob('https://greenhouse.io.evil.example/x', agg).ok, false)  // host palsu bernama ATS ditolak
})

// Perilaku: lowongan di ATS hanya boleh pindah dalam vendor yang sama.
test('pageMatchesJob: lowongan di ATS hanya boleh pindah dalam vendor yang sama, bukan ke vendor lain', () => {
  const gh = job('https://boards.greenhouse.io/acme/jobs/1')  // lowongan di Greenhouse
  assert.deepEqual(pageMatchesJob('https://job-boards.greenhouse.io/acme/jobs/1', gh), { ok: true, rule: 'same_site' })  // Greenhouse lain: ok
  assert.equal(pageMatchesJob('https://jobs.lever.co/acme/1', gh).ok, false)  // Lever: ditolak
})

// Perilaku: ATS multi-tenant per subdomain (Workday, BambooHR) butuh host yang sama persis.
test('pageMatchesJob: ATS multi-tenant per subdomain butuh host yang sama persis', () => {
  const wd = job('https://acme.wd5.myworkdayjobs.com/en-US/careers/job/1')
  assert.equal(pageMatchesJob('https://acme.wd5.myworkdayjobs.com/en-US/careers/apply', wd).ok, true)  // tenant yang sama: ok
  assert.equal(pageMatchesJob('https://rival.wd5.myworkdayjobs.com/en-US/careers/apply', wd).ok, false)  // tenant saingan: ditolak
  const bamboo = job('https://acme.bamboohr.com/careers/1')
  assert.equal(pageMatchesJob('https://rival.bamboohr.com/careers/2', bamboo).ok, false)  // BambooHR: tenant lain ditolak
})

// Perilaku: tautan ATS dari deskripsi lowongan ikut dianggap host lowongan.
test('pageMatchesJob: tautan ATS dari deskripsi (resolved apply url) ikut menjadi host lowongan', () => {
  const j = job('https://www.jobstreet.co.id/id/job/1', { description: 'Lamar di https://jobs.lever.co/acme/abc-123 sekarang' })  // deskripsi memuat tautan Lever
  assert.equal(pageMatchesJob('https://jobs.lever.co/acme/abc-123/apply', j).ok, true)  // halaman Lever tersebut: ok
  // Lowongan non-ATS: host ATS lain yang dikenal juga boleh (aturan ke-3), tetapi situs asing tetap tidak
  assert.equal(pageMatchesJob('https://evil.example/apply', j).ok, false)  // host asing: tetap ditolak
})

// Perilaku: tanpa URL lowongan atau tanpa baris lowongan, ditolak dengan alasan jelas.
test('pageMatchesJob: tanpa URL lowongan atau tanpa baris lowongan ditolak', () => {
  assert.deepEqual(pageMatchesJob('https://boards.greenhouse.io/x', job(null)), { ok: false, rule: 'no_job_url' })  // lowongan tanpa URL
  assert.deepEqual(pageMatchesJob('https://boards.greenhouse.io/x', null), { ok: false, rule: 'no_job_url' })  // lowongan null
  assert.deepEqual(pageMatchesJob('not a url', job('https://a.com')), { ok: false, rule: 'invalid_page_url' })  // URL halaman rusak
})

// Perilaku: portal login (JobStreet, Glints, Kalibrr, Dealls) cocok di domain sendiri, termasuk antar-domain regional.
test('pageMatchesJob: portal login (JobStreet, Glints, Kalibrr, Dealls) cocok di domain sendiri, termasuk subdomain', () => {
  const cases: Array<[string, string]> = [  // pasangan [URL lowongan, URL halaman]
    ['https://id.jobstreet.com/id/job/1', 'https://id.jobstreet.com/id/job/1/apply'],
    ['https://id.jobstreet.com/id/job/1', 'https://www.jobstreet.com/id/job/1/apply'],
    ['https://glints.com/id/opportunities/jobs/abc', 'https://glints.com/id/opportunities/jobs/abc/apply'],
    ['https://www.kalibrr.com/c/acme/jobs/1', 'https://kalibrr.com/apply/1'],
    ['https://dealls.com/loker/backend~acme', 'https://dealls.com/loker/backend~acme/apply'],
  ]
  for (const [jobUrl, pageUrl] of cases) assert.equal(pageMatchesJob(pageUrl, job(jobUrl)).ok, true, `${jobUrl} -> ${pageUrl}`)  // semua pasangan harus cocok
})

// Perilaku: tautan lama (jobstreet.co.id, kalibrr.id) yang dialihkan ke domain baru tetap cocok.
test('pageMatchesJob: tautan lama jobstreet.co.id dan kalibrr.id yang dialihkan ke domain baru tetap cocok (satu keluarga portal)', () => {
  assert.deepEqual(pageMatchesJob('https://id.jobstreet.com/id/job/1/apply', job('https://www.jobstreet.co.id/id/job/1')), { ok: true, rule: 'same_portal' })  // lama ke baru
  assert.deepEqual(pageMatchesJob('https://www.jobstreet.co.id/id/job/1', job('https://id.jobstreet.com/id/job/1')), { ok: true, rule: 'same_portal' })  // baru ke lama
  assert.deepEqual(pageMatchesJob('https://www.kalibrr.com/c/acme/jobs/1', job('https://www.kalibrr.id/c/acme/jobs/1')), { ok: true, rule: 'same_portal' })  // Kalibrr: komputasi sama
  assert.deepEqual(pageMatchesJob('https://kalibrr.id/c/acme/jobs/1', job('https://www.kalibrr.com/c/acme/jobs/1')), { ok: true, rule: 'same_portal' })
})

// Perilaku: portal tidak tertukar dengan portal lain, ATS, situs perusahaan, atau host mirip.
test('pageMatchesJob: portal login tidak tertukar dengan portal lain, ATS, situs perusahaan, atau host mirip', () => {
  const glints = job('https://glints.com/id/opportunities/jobs/abc')  // lowongan Glints
  const dealls = job('https://dealls.com/loker/backend~acme')  // lowongan Dealls
  const jobstreet = job('https://id.jobstreet.com/id/job/1')  // lowongan JobStreet

  // Portal lain bukan keluarga yang sama.
  assert.equal(pageMatchesJob('https://dealls.com/loker/x', glints).ok, false)  // Dealls bukan Glints
  assert.equal(pageMatchesJob('https://glints.com/id/opportunities/jobs/abc', dealls).ok, false)
  assert.equal(pageMatchesJob('https://www.kalibrr.com/c/acme/jobs/1', jobstreet).ok, false)  // Kalibrr bukan JobStreet
  assert.equal(pageMatchesJob('https://www.jobstreet.co.id/id/job/1', glints).ok, false)
  // Host mirip: bukan portalnya.
  assert.equal(pageMatchesJob('https://glints.com.evil.test/id/opportunities/jobs/abc', glints).ok, false)  // host mirip Glints: ditolak
  assert.equal(pageMatchesJob('https://notdealls.com/loker/x', dealls).ok, false)  // host mirip Dealls: ditolak
  assert.equal(pageMatchesJob('https://jobstreet.com.evil.test/job/1', jobstreet).ok, false)
  assert.equal(pageMatchesJob('https://kalibrr.id.evil.test/c/acme/jobs/1', job('https://www.kalibrr.com/c/acme/jobs/1')).ok, false)  // host mirip Kalibrr: ditolak
  // Lowongan di ATS atau situs perusahaan tidak boleh berpindah ke halaman portal login (portal bukan tujuan lompatan ATS).
  assert.equal(pageMatchesJob('https://id.jobstreet.com/id/job/1/apply', job('https://boards.greenhouse.io/acme/jobs/1')).ok, false)  // lowongan di Greenhouse tidak boleh menuju JobStreet
  assert.equal(pageMatchesJob('https://glints.com/id/opportunities/jobs/abc', job('https://careers.acme.com/jobs/1')).ok, false)
  // Portal login tidak ikut dikenali sebagai host ATS.
  for (const host of ['id.jobstreet.com', 'jobstreet.co.id', 'glints.com', 'kalibrr.com', 'kalibrr.id', 'dealls.com']) {  // portal login bukan "ATS dikenal"
    assert.equal(isKnownAtsHostname(host), false, host)
  }
})
