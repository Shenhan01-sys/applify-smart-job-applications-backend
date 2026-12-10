// FILE TES: tests/apply-channel.test.ts. Menguji penentuan kanal lamaran: services/apply-channel.ts (classifyJobChannel, extractApplyEmail, extractPublicAtsUrl, isLoginPortalHost, daftar domain)
// dan rute GET /api/jobs/:id/channel di api/routes/jobs.ts. Jenis: tes unit dan integrasi tanpa jaringan (DB palsu buatan tangan, Fastify app.inject). Cara menjalankan: `npx tsx --test tests/apply-channel.test.ts`.
// Konsep: kanal menentukan siapa yang mengirim lamaran: public_ats (formulir publik, dikerjakan worker atau ekstensi), auth_portal (butuh login, ekstensi), email_direct (kirim email), external_web, dan manualOnly (LinkedIn).
// Padanan Laravel: unit test pada strategy class yang memilih handler berdasarkan URL.
import test from 'node:test'  // test: pendaftar kasus uji (impor default)
import assert from 'node:assert/strict'  // assert strict
import Fastify from 'fastify'  // Fastify: server uji
import {  // daftar domain dan fungsi klasifikasi yang diuji
  AUTH_PORTAL_DOMAINS,
  EXTENSION_LOGIN_PORTAL_DOMAINS,
  PUBLIC_ATS_DOMAINS,
  classifyJobChannel,
  extractApplyEmail,
  extractPublicAtsUrl,
  isLoginPortalHost,
} from '../services/apply-channel.js'
import { KNOWN_ATS_DOMAINS } from '../services/page-host.js'  // daftar ATS yang dikenal worker
import { jobRoutes } from '../api/routes/jobs.js'  // rute jobs asli

// Kasus: URL Greenhouse, Lever, dan Workable diklasifikasikan public_ats; Greenhouse dan Workable dikerjakan worker, Lever ekstensi lebih dulu.
test('classifyJobChannel: Greenhouse / Lever URL diklasifikasikan sebagai public_ats dan mendukung worker', () => {
  const gh = classifyJobChannel({  // Greenhouse
    platform: 'greenhouse',
    external_url: 'https://boards.greenhouse.io/acme/jobs/12345',
  })
  assert.equal(gh.channel, 'public_ats')  // kanal ATS publik
  assert.equal(gh.autoWorkerSupported, true)  // worker didukung
  assert.equal(gh.extensionSupported, true)  // ekstensi juga didukung
  assert.equal(gh.manualOnly, false)  // bukan manual

  const workable = classifyJobChannel({  // Workable
    platform: 'career',
    external_url: 'https://apply.workable.com/acme/j/ABC123DEF4/',
  })
  assert.equal(workable.channel, 'public_ats')  // ATS publik
  assert.equal(workable.autoWorkerSupported, true)  // worker didukung

  // REQ-061 (3 Des 2026): Lever, Ashby, dan SmartRecruiters tetap public_ats tetapi ekstensi lebih dulu, bukan worker.
  const lever = classifyJobChannel({  // Lever (ekstensi lebih dulu)
    platform: 'career',
    external_url: 'https://jobs.lever.co/acme/ab12-cd34',
  })
  assert.equal(lever.channel, 'public_ats')  // ATS publik
  assert.equal(lever.autoWorkerSupported, false)  // worker tidak dipakai lebih dulu
  assert.equal(lever.extensionFirst, true)  // ekstensi lebih dulu
  assert.equal(lever.extensionSupported, true)  // ekstensi didukung
})

// Kasus: lowongan portal dengan tautan ATS publik di deskripsi dinaikkan menjadi public_ats.
test('classifyJobChannel: lowongan portal dengan tautan ATS publik di deskripsi ditingkatkan menjadi public_ats', () => {
  const res = classifyJobChannel({  // lowongan JobStreet dengan tautan Ashby di deskripsi
    platform: 'jobstreet',
    external_url: 'https://id.jobstreet.com/job/999999',
    description: 'Please apply via our ATS at https://jobs.ashbyhq.com/acme/backend-engineer.',
  })
  assert.equal(res.channel, 'public_ats')  // naik ke ATS publik
  assert.equal(res.resolvedApplyUrl, 'https://jobs.ashbyhq.com/acme/backend-engineer')  // URL hasil resolusi
  assert.equal(res.applyUrl, 'https://jobs.ashbyhq.com/acme/backend-engineer')  // URL lamar memakai URL ATS
  // REQ-061: Ashby langsung ke ekstensi, jadi worker bukan jalur pertama.
  assert.equal(res.autoWorkerSupported, false)  // Ashby: ekstensi lebih dulu
  assert.equal(res.extensionFirst, true)  // ekstensi lebih dulu

  const greenhouse = classifyJobChannel({  // tautan Greenhouse
    platform: 'jobstreet',
    external_url: 'https://id.jobstreet.com/job/999999',
    description: 'Please apply via https://boards.greenhouse.io/acme/jobs/12345.',
  })
  assert.equal(greenhouse.channel, 'public_ats')  // ATS publik
  assert.equal(greenhouse.autoWorkerSupported, true)  // worker didukung
  assert.equal(greenhouse.extensionFirst, undefined)  // bukan ekstensi-dulu
})

// Kasus: lowongan LinkedIn selalu manualOnly dan menonaktifkan worker maupun ekstensi.
test('classifyJobChannel: lowongan LinkedIn selalu manualOnly dan menonaktifkan worker maupun ekstensi', () => {
  const li = classifyJobChannel({  // LinkedIn dengan email di deskripsi
    platform: 'linkedin',
    external_url: 'https://www.linkedin.com/jobs/view/4012345678/',
    description: 'Kirim lamaran atau kontak jobs@acme.io',
  })
  assert.equal(li.manualOnly, true)  // manual saja
  assert.equal(li.autoWorkerSupported, false)  // worker mati
  assert.equal(li.extensionSupported, false)  // ekstensi mati
  assert.equal(li.channel, 'auth_portal')  // kanal auth_portal
})

// Kasus: JobStreet, Glints, Kalibrr, Workday tanpa ATS atau email diklasifikasikan auth_portal (pakai ekstensi).
test('classifyJobChannel: JobStreet/Glints/Kalibrr tanpa ATS/email diklasifikasikan sebagai auth_portal (pakai ekstensi)', () => {
  for (const url of [  // empat URL portal login
    'https://id.jobstreet.com/id/job/123',
    'https://www.kalibrr.com/c/acme/jobs/123',
    'https://glints.com/id/opportunities/jobs/abc/123',
    'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/SWE_1',
  ]) {
    const res = classifyJobChannel({ external_url: url })  // klasifikasi
    assert.equal(res.channel, 'auth_portal')  // auth_portal
    assert.equal(res.autoWorkerSupported, false)  // worker mati
    assert.equal(res.extensionSupported, true)  // ekstensi didukung
    assert.equal(res.manualOnly, false)  // bukan manual
  }
})

// Kasus: email rekruter valid di deskripsi menjadi email_direct; noreply, privacy, dan example diabaikan.
test('classifyJobChannel: email rekruter valid di deskripsi diklasifikasikan sebagai email_direct dan mengabaikan noreply/example', () => {
  assert.equal(  // ambil email pertama yang layak
    extractApplyEmail('No-reply: noreply@company.com or privacy@company.com. Send CV to talent@acme.co.id!'),  // noreply dan privacy dilewati
    'talent@acme.co.id'  // talent dipilih
  )
  assert.equal(extractApplyEmail('Test sample@example.com or sentry@sentry.io'), null)  // alamat contoh dan sentry: tidak ada

  const res = classifyJobChannel({  // lowongan Dealls dengan email HRD
    platform: 'dealls',
    external_url: 'https://dealls.com/loker/backend',
    description: 'Kirim CV dan portofolio ke hiring@startup.id sebelum Jumat.',
  })
  assert.equal(res.channel, 'email_direct')  // kanal email langsung
  assert.equal(res.applyEmail, 'hiring@startup.id')  // alamat tujuan
  assert.equal(res.emailApplySupported, true)  // kirim email didukung
  assert.equal(res.autoWorkerSupported, false)  // worker mati
})

// Kasus: extractPublicAtsUrl menolak skema bukan http(s) seperti javascript:.
test('extractPublicAtsUrl: menolak skema non-http(s) seperti javascript:', () => {
  assert.equal(extractPublicAtsUrl('javascript:alert(1) https://apply.workable.com/j/ABC123'), 'https://apply.workable.com/j/ABC123')  // URL berbahaya dilewati, URL sah diambil
  assert.equal(classifyJobChannel({ external_url: 'javascript:alert(1)' }).applyUrl, null)  // external_url berbahaya: tanpa URL lamar
})

// Kasus: GET /api/jobs/:id/channel: butuh login (401), validasi id (404), id tak ada (404), dan mengembalikan klasifikasi kanal (200).
test('GET /api/jobs/:id/channel: butuh auth, validasi id, kembalikan 404 atau klasifikasi kanal', async () => {
  const app = Fastify()  // app uji
  const selectedColumns: string[] = []  // rekaman kolom yang dipilih
  const fakeDb: any = {  // DB palsu buatan tangan
    from() {  // from() mengembalikan query builder palsu
      return {
        select(cols: string) {  // select mencatat kolom
          // jobs tidak punya kolom `platform` (kolomnya `platform_source`): memilihnya membuat PostgREST menolak kueri.
          selectedColumns.push(cols)  // catat
          return this  // rantai
        },
        eq(_col: string, val: string) {  // eq menyimpan id yang dicari
          this._id = val  // simpan id
          return this  // rantai
        },
        async maybeSingle() {  // maybeSingle mengembalikan satu baris
          if (this._id === 'job-1') {  // hanya id job-1 yang ada
            return {
              data: {  // baris lowongan Kalibrr
                id: 'job-1',
                platform: 'kalibrr',
                external_url: 'https://www.kalibrr.com/c/acme/jobs/1',
                description: 'Apply online',
              },
              error: null,
            }
          }
          return { data: null, error: null }  // selain itu: tidak ditemukan
        },
      }
    },
  }

  let currentUser: string | null = 'user-1'  // pengguna login saat ini
  app.addHook('preHandler', async (req: any) => {  // hook auth palsu
    if (currentUser) req.user = { id: currentUser }  // pasang pengguna bila ada
  })
  await app.register(jobRoutes, { prefix: '/api/jobs', db: fakeDb })  // pasang rute jobs dengan DB palsu

  currentUser = null  // tanpa login
  const r401 = await app.inject({ method: 'GET', url: '/api/jobs/job-1/channel' })  // panggil rute
  assert.equal(r401.statusCode, 401)  // 401

  currentUser = 'user-1'  // login
  const rBadId = await app.inject({ method: 'GET', url: '/api/jobs/bad%20id!/channel' })  // id mengandung spasi dan tanda seru
  assert.equal(rBadId.statusCode, 404)  // 404

  const rMissing = await app.inject({ method: 'GET', url: '/api/jobs/unknown/channel' })  // id tak dikenal
  assert.equal(rMissing.statusCode, 404)  // 404

  const rOk = await app.inject({ method: 'GET', url: '/api/jobs/job-1/channel' })  // id sah
  assert.equal(rOk.statusCode, 200)  // 200
  const body = rOk.json()  // badan respons
  assert.equal(body.channel, 'auth_portal')  // kanal auth_portal
  assert.equal(body.extensionSupported, true)  // ekstensi didukung
  assert.equal(body.manualOnly, false)  // bukan manual
  assert.ok(selectedColumns.length > 0)  // ada kolom yang dipilih
  for (const cols of selectedColumns) {  // tiap pilihan kolom
    assert.ok(cols.split(',').map((c) => c.trim()).includes('platform_source'), cols)  // memakai platform_source
    assert.ok(!cols.split(',').map((c) => c.trim()).includes('platform'), cols)  // tidak memakai kolom platform yang tidak ada
  }
})

// ---- Portal login yang diisi ekstensi: JobStreet, Glints, Kalibrr, Dealls ------------------------------------------

// Kasus: EXTENSION_LOGIN_PORTAL_DOMAINS: enam domain portal, ada di AUTH_PORTAL_DOMAINS, tidak pernah di daftar ATS publik.
test('EXTENSION_LOGIN_PORTAL_DOMAINS: enam domain portal, termasuk di AUTH_PORTAL_DOMAINS, tidak pernah di daftar ATS publik', () => {
  assert.deepEqual([...EXTENSION_LOGIN_PORTAL_DOMAINS].sort(), [  // daftar harus persis enam domain
    'dealls.com',
    'glints.com',
    'jobstreet.co.id',
    'jobstreet.com',
    'kalibrr.com',
    'kalibrr.id',
  ])
  for (const d of EXTENSION_LOGIN_PORTAL_DOMAINS) {  // untuk tiap domain portal login
    assert.ok((AUTH_PORTAL_DOMAINS as readonly string[]).includes(d), `${d} harus ada di AUTH_PORTAL_DOMAINS`)  // ada di daftar portal login
    assert.equal((PUBLIC_ATS_DOMAINS as readonly string[]).includes(d), false, `${d} tidak boleh jadi ATS publik (jalur worker)`)  // bukan ATS publik (jalur worker)
    assert.equal(KNOWN_ATS_DOMAINS.includes(d), false, `${d} tidak boleh jadi KNOWN_ATS_DOMAINS (daftar ATS yang dikenal worker)`)  // bukan ATS yang dikenal worker
  }
  // Tidak ada domain portal login yang diam-diam menumpang di daftar ATS atau sebaliknya.
  for (const d of KNOWN_ATS_DOMAINS) assert.equal(isLoginPortalHost(d), false, d)  // domain ATS tidak boleh dianggap portal login
})

// Kasus: isLoginPortalHost: domain, subdomain, dan www cocok; host mirip dan awalan menempel ditolak.
test('isLoginPortalHost: domain, subdomain, dan www cocok; host mirip dan awalan menempel ditolak', () => {
  for (const host of [  // host yang HARUS cocok
    'id.jobstreet.com',
    'www.jobstreet.com',
    'jobstreet.com',
    'jobstreet.co.id',
    'www.jobstreet.co.id',
    'glints.com',
    'www.glints.com',
    'kalibrr.com',
    'www.kalibrr.com',
    'kalibrr.id',
    'dealls.com',
    'api.dealls.com',
    'ID.JobStreet.COM',
  ]) {
    assert.equal(isLoginPortalHost(host), true, host)  // cocok
  }
  for (const host of [  // host yang HARUS ditolak
    'glints.com.evil.test',
    'notdealls.com',
    'evil-glints.com',
    'jobstreet.com.evil.test',
    'jobstreet.co.id.evil.test',
    'kalibrr.id.evil.test',
    'kalibrr.net',
    'dealls.co',
    'linkedin.com',
    '',
  ]) {
    assert.equal(isLoginPortalHost(host), false, host)  // tidak cocok
  }
})

// Kasus: tiap portal login (termasuk id.jobstreet.com, jobstreet.co.id, kalibrr.id) menuju ekstensi, bukan worker.
test('classifyJobChannel: tiap portal login (termasuk id.jobstreet.com, jobstreet.co.id, kalibrr.id) menuju ekstensi, bukan worker', () => {
  for (const url of [  // daftar URL portal login
    'https://id.jobstreet.com/id/job/123',
    'https://www.jobstreet.co.id/id/job/123',
    'https://glints.com/id/opportunities/jobs/abc/123',
    'https://www.kalibrr.com/c/acme/jobs/123',
    'https://www.kalibrr.id/c/acme/jobs/123',
    'https://dealls.com/loker/backend-engineer~acme',
  ]) {
    const res = classifyJobChannel({ external_url: url })  // klasifikasi
    assert.equal(res.channel, 'auth_portal', url)  // auth_portal
    assert.equal(res.autoWorkerSupported, false, `${url}: worker tidak boleh mengisi/mengirim di portal login`)  // worker tidak boleh mengisi atau mengirim di portal login
    assert.equal(res.emailApplySupported, false, url)  // email tidak didukung
    assert.equal(res.extensionSupported, true, url)  // ekstensi didukung
    assert.equal(res.manualOnly, false, url)  // bukan manual
    assert.equal(res.applyUrl, url)  // URL lamar dipertahankan
  }
})

// Kasus: label platform ATS pada URL portal login tidak mengirim lowongan ke worker (URL yang menentukan, bukan label).
test('classifyJobChannel: label platform ATS pada URL portal login tidak mengirim lowongan ke worker', () => {
  for (const platform of ['greenhouse', 'lever', 'workable', 'bamboohr']) {  // label ATS salah pasang
    const res = classifyJobChannel({ platform, external_url: 'https://id.jobstreet.com/id/job/123' })  // klasifikasi
    assert.equal(res.channel, 'auth_portal', platform)  // tetap auth_portal
    assert.equal(res.autoWorkerSupported, false, platform)  // worker mati
    assert.equal(res.extensionSupported, true, platform)  // ekstensi didukung
  }
  // Kontrol: label ATS pada URL ATS tetap ke worker.
  const ok = classifyJobChannel({ platform: 'greenhouse', external_url: 'https://boards.greenhouse.io/acme/jobs/1' })
  assert.equal(ok.channel, 'public_ats')  // ATS publik
  assert.equal(ok.autoWorkerSupported, true)  // worker didukung
})

// Kasus: host mirip portal login (suffix palsu, awalan menempel) bukan auth_portal dan tidak pernah mendukung worker.
test('classifyJobChannel: host mirip portal login bukan auth_portal dan tidak pernah mendukung worker', () => {
  for (const url of [  // daftar host tiruan
    'https://glints.com.evil.test/id/opportunities/jobs/abc',
    'https://notdealls.com/loker/x',
    'https://jobstreet.com.evil.test/job/1',
    'https://kalibrr.id.evil.test/c/acme/jobs/1',
  ]) {
    const res = classifyJobChannel({ external_url: url })  // klasifikasi
    assert.equal(res.channel, 'external_web', url)  // external_web
    assert.equal(res.autoWorkerSupported, false, url)  // worker mati
  }
})
