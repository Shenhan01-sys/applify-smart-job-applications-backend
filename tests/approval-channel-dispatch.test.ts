// Tes integrasi: Setujui (POST /api/approvals/:id/approve) harus memilih jalur eksekusi yang benar: worker, ekstensi, email langsung, atau manual (LinkedIn).
// Source: services/apply-channel.ts (classifyJobChannel, routesToExtension, approvalDispatchTarget, logShowsCaptcha) dan api/routes/approval.ts.
// Antrean dipalsukan; tes memeriksa apa yang diantrekan. Padanan Laravel: Queue::fake() lalu Queue::assertPushed. Jalankan: npx tsx --test tests/approval-channel-dispatch.test.ts
import test from 'node:test'  // node:test default export, padanan PHPUnit TestCase
import assert from 'node:assert/strict'  // Pengecekan strict (===)
import Fastify from 'fastify'  // Fastify dijalankan tanpa jaringan lewat inject
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: tabel palsu di memori
import { approvalRoutes } from '../api/routes/approval.js'  // Plugin route persetujuan
import {
  approvalDispatchTarget,  // Menentukan target dari kanal
  classifyJobChannel,  // Klasifikasi kanal lowongan
  routesToExtension,  // Apakah kanal ini dikerjakan ekstensi
} from '../services/apply-channel.js'  // Sumber impor: ../services/apply-channel.js

/**
 * E2E-01 (audit 26 Nov 2026): POST /api/approvals/:id/approve tidak boleh mengantrekan
 * pekerjaan worker (`apply`) maupun ekstensi (`extension_apply`) untuk lowongan `email_direct`
 * atau `manualOnly` (LinkedIn), termasuk lowongan portal (mis. JobStreet) yang deskripsinya
 * memuat alamat email rekruter valid.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111'  // ID pengguna uji
const JOB_ID = '22222222-2222-4222-8222-222222222222'  // ID lowongan uji
const APP_ID = '33333333-3333-4333-8333-333333333333'  // ID aplikasi uji
const APPROVAL_ID = '44444444-4444-4444-8444-444444444444'  // ID persetujuan uji
const FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // Kedaluwarsa satu jam lagi

function buildHarness(jobRow: Record<string, any>, extra: Record<string, any[]> = {}) {  // Menyiapkan database dan antrean palsu untuk satu skenario lowongan
  const db = new FakeDb({  // Database palsu
    jobs: [{ id: JOB_ID, title: 'Backend Engineer', company: 'PT Contoh', ...jobRow }],  // Tabel lowongan; jobRow menimpa kolom tertentu
    ai_applications: [{ id: APP_ID, user_id: USER_ID, job_id: JOB_ID, status: 'ready', cover_letter: 'Surat awal' }],  // Aplikasi AI berstatus ready
    approval_requests: [  // Satu persetujuan pending
      {
        id: APPROVAL_ID,
        user_id: USER_ID,
        job_id: JOB_ID,
        application_id: APP_ID,
        job_title: 'Backend Engineer',
        company: 'PT Contoh',
        platform: jobRow.platform_source ?? 'web',  // Platform ikut lowongan
        cover_letter: 'Surat awal',
        status: 'pending',
        expires_at: FUTURE,  // Pending, belum kedaluwarsa
      },
    ],
    user_automation_settings: [{ id: 's1', user_id: USER_ID, extension_auto_use: true }],  // Pengaturan: ekstensi boleh dipakai otomatis
    ...extra,  // Tabel tambahan dari tes
  })

  const queued: Array<{ kind: 'worker' | 'extension'; userId: string; approvalId: string }> = []  // Daftar yang tercatat di antrean palsu
  const queue = {  // Antrean palsu (mock) pengganti BullMQ
    async addApprovedApplyJob(userId: string, approvalId: string) {  // Antre ke worker
      queued.push({ kind: 'worker', userId, approvalId })  // Catat jenis worker
      return { id: 'q-worker-1' }  // Kembalikan ID antrean palsu
    },
    async addApprovedExtensionApplyJob(userId: string, approvalId: string) {  // Antre ke ekstensi
      queued.push({ kind: 'extension', userId, approvalId })  // Catat jenis extension
      return { id: 'q-ext-1' }  // Kembalikan ID antrean palsu
    },
  }

  return { db, queue, queued }  // Kembalikan paket pembantu
}

async function approveWith(jobRow: Record<string, any>, body: Record<string, any> = {}, extra: Record<string, any[]> = {}) {  // Menyetujui persetujuan dengan lowongan tertentu lalu mengembalikan respons
  const { db, queue, queued } = buildHarness(jobRow, extra)  // Siapkan database dan antrean
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth
    req.user = { id: USER_ID }  // Pengguna uji
  })
  await app.register(approvalRoutes, {  // Daftarkan route
    prefix: '/api/approvals',  // Prefix route
    db: db as any,  // Database palsu
    queue: queue as any,  // Antrean palsu
    guard: { checkActionRateLimit: async () => {} },  // Pembatas laju yang selalu lolos
  })
  const res = await app.inject({  // Kirim permintaan Setujui
    method: 'POST',  // Metode POST
    url: `/api/approvals/${APPROVAL_ID}/approve`,  // URL approve
    payload: body,  // Isi permintaan dari tes
  })
  await app.close()  // Tutup app
  return { res, body: res.json(), db, queued }  // Kembalikan respons dan catatan antrean
}

test('routesToExtension & approvalDispatchTarget: email_direct pada URL JobStreet tidak dirutekan ke ekstensi maupun worker', () => {  // Tes: lowongan JobStreet yang isinya minta kirim email tidak dirutekan ke ekstensi, dan LinkedIn manual saja
  const jobstreetWithEmail = classifyJobChannel({  // Klasifikasi JobStreet dengan email di deskripsi
    platform: 'jobstreet',
    external_url: 'https://id.jobstreet.com/id/job/999',
    description: 'Kirim lamaran dan CV ke rekrutmen@perusahaan.co.id sebelum Jumat.',
  })
  assert.equal(jobstreetWithEmail.channel, 'email_direct')  // Kanal email_direct
  assert.equal(routesToExtension(jobstreetWithEmail), false)  // Tidak ke ekstensi
  assert.equal(approvalDispatchTarget(jobstreetWithEmail), 'email_direct')  // Target email_direct

  const linkedin = classifyJobChannel({  // Klasifikasi LinkedIn
    platform: 'linkedin',
    external_url: 'https://www.linkedin.com/jobs/view/123456/',
  })
  assert.equal(linkedin.manualOnly, true)  // LinkedIn hanya manual
  assert.equal(routesToExtension(linkedin), false)  // Tidak ke ekstensi
  assert.equal(approvalDispatchTarget(linkedin), 'manual')  // Target manual

  const jobstreetPortal = classifyJobChannel({  // JobStreet tanpa email
    platform: 'jobstreet',
    external_url: 'https://id.jobstreet.com/id/job/999',
    description: 'Lamar langsung lewat tombol di portal.',
  })
  assert.equal(routesToExtension(jobstreetPortal), true)  // JobStreet portal ke ekstensi
  assert.equal(approvalDispatchTarget(jobstreetPortal), 'extension')  // Target extension

  const greenhouse = classifyJobChannel({  // Greenhouse
    platform: 'greenhouse',
    external_url: 'https://boards.greenhouse.io/acme/jobs/123',
  })
  assert.equal(approvalDispatchTarget(greenhouse), 'worker')  // Target worker
})

test('POST /:id/approve pada lowongan email_direct menyetujui persetujuan tanpa mengantrekan worker atau ekstensi', async () => {  // Tes: lowongan email_direct disetujui tanpa mengantrekan apa pun (email dikirim lewat jalur lain)
  const { res, body, db, queued } = await approveWith(  // Jalankan Setujui dengan lowongan email
    {
      platform_source: 'jobstreet',
      external_url: 'https://id.jobstreet.com/id/job/777',
      description: 'Silakan kirim CV ke hr@contoh.co.id',
    },
    { cover_letter: 'Surat yang disetujui untuk email' }
  )

  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(body.success, true)  // Berhasil
  assert.equal(body.queue_job_id, null)  // Tidak ada ID antrean
  assert.equal(body.apply_channel, 'email_direct')  // Kanal email_direct
  assert.equal(body.queued, false)  // Tidak diantrekan
  assert.equal(queued.length, 0, 'worker dan ekstensi tidak boleh diantrekan untuk email_direct')  // Antrean harus kosong

  const approval = db.rows('approval_requests')[0]  // Baris persetujuan setelah disetujui
  assert.equal(approval.status, 'approved')  // Status approved
  assert.ok(approval.reviewed_at)  // Waktu tinjauan terisi
  assert.equal(approval.cover_letter, 'Surat yang disetujui untuk email')  // Surat yang disunting ikut tersimpan
  assert.equal(approval.apply_channel, undefined, 'tidak menulis nilai di luar CHECK constraint DB')  // Kolom kanal tidak ditulis agar tidak melanggar CHECK
  assert.equal(db.rows('ai_applications')[0].cover_letter, 'Surat yang disetujui untuk email')  // Surat juga disalin ke aplikasi
})

test('POST /:id/approve pada lowongan LinkedIn (manualOnly) menyetujui persetujuan tanpa mengantrekan worker atau ekstensi', async () => {  // Tes: LinkedIn (hanya manual) disetujui tanpa antrean; pengguna melamar sendiri
  const { res, body, db, queued } = await approveWith({  // Setujui lowongan LinkedIn
    platform_source: 'linkedin',
    external_url: 'https://www.linkedin.com/jobs/view/4012345678/',
    description: 'Apply on LinkedIn',
  })

  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(body.success, true)  // Berhasil
  assert.equal(body.queue_job_id, null)  // Tidak ada ID antrean
  assert.equal(body.apply_channel, 'manual')  // Kanal manual
  assert.equal(body.queued, false)  // Tidak diantrekan
  assert.equal(body.manual_only, true)  // Ditandai manual_only
  assert.equal(queued.length, 0, 'LinkedIn tidak boleh masuk antrean worker maupun ekstensi')  // Antrean kosong

  const approval = db.rows('approval_requests')[0]  // Baris persetujuan
  assert.equal(approval.status, 'approved')  // Status approved
  assert.ok(approval.reviewed_at)  // Waktu tinjauan terisi
  assert.equal(approval.apply_channel, undefined)  // Kolom kanal tidak ditulis
})

test('POST /:id/approve pada ATS publik tetap mengantrekan worker dan portal login tetap ke ekstensi', async () => {  // Tes: ATS publik tetap ke worker, portal berlogin tetap ke ekstensi (tidak ada regresi)
  const gh = await approveWith({  // Setujui Greenhouse
    platform_source: 'greenhouse',
    external_url: 'https://boards.greenhouse.io/acme/jobs/1',
    description: 'Apply via Greenhouse',
  })
  assert.equal(gh.res.statusCode, 200)  // 200 OK
  assert.equal(gh.body.apply_channel, 'worker')  // Kanal worker
  assert.equal(gh.body.queue_job_id, 'q-worker-1')  // ID antrean worker
  assert.deepEqual(gh.queued, [{ kind: 'worker', userId: USER_ID, approvalId: APPROVAL_ID }])  // Satu pekerjaan worker tercatat

  const js = await approveWith({  // Setujui JobStreet
    platform_source: 'jobstreet',
    external_url: 'https://id.jobstreet.com/id/job/888',
    description: 'Lamar di JobStreet tanpa email',
  })
  assert.equal(js.res.statusCode, 200)  // 200 OK
  assert.equal(js.body.apply_channel, 'extension')  // Kanal extension
  assert.equal(js.body.queue_job_id, 'q-ext-1')  // ID antrean ekstensi
  assert.deepEqual(js.queued, [{ kind: 'extension', userId: USER_ID, approvalId: APPROVAL_ID }])  // Satu pekerjaan ekstensi tercatat
})

const WORKABLE = { platform_source: 'workable', external_url: 'https://apply.workable.com/acme/j/ABC123/' }  // Lowongan Workable (ATS publik yang kadang diblok CAPTCHA)

test('Workable tanpa riwayat CAPTCHA: Setujui tetap ke worker', async () => {  // Tes: Workable tanpa riwayat CAPTCHA tetap ke worker
  const { res, queued } = await approveWith(WORKABLE)  // Setujui
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.deepEqual(queued.map((q) => q.kind), ['worker'])  // Hanya worker
})

test('Workable yang pernah tertahan CAPTCHA (submit_check captcha_blocked): Setujui ulang dialihkan ke ekstensi', async () => {  // Tes: Workable yang pernah diblok CAPTCHA dialihkan ke ekstensi (pengguna bisa menyelesaikan CAPTCHA sendiri)
  const logs = [  // Riwayat log berisi captcha_blocked
    { id: 'l1', user_id: USER_ID, job_id: JOB_ID, status: 'submit_unverified', created_at: '2026-11-30T15:28:50Z', details: { submit_check: { verdict: 'captcha_blocked' } } },
  ]
  const { res, body, queued } = await approveWith(WORKABLE, {}, { application_logs: logs })  // Setujui dengan log itu
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(body.apply_channel, 'extension')  // Kanal extension
  assert.deepEqual(queued.map((q) => q.kind), ['extension'])  // Hanya ekstensi
})

test('CAPTCHA milik pengguna lain atau lowongan lain tidak memindah kanal', async () => {  // Tes: CAPTCHA milik pengguna atau lowongan lain tidak boleh memindah kanal (filter user_id dan job_id)
  const logs = [  // Log milik pengguna lain
    { id: 'l1', user_id: 'other-user', job_id: JOB_ID, created_at: '2026-11-30T15:00:00Z', details: { reason: 'captcha_blocked' } },
    { id: 'l2', user_id: USER_ID, job_id: 'other-job', created_at: '2026-11-30T15:00:00Z', details: { reason: 'captcha_blocked' } },  // Log untuk lowongan lain
  ]
  const { queued } = await approveWith(WORKABLE, {}, { application_logs: logs })  // Setujui
  assert.deepEqual(queued.map((q) => q.kind), ['worker'])  // Tetap worker
})

test('logShowsCaptcha: reason atau submit_check.verdict captcha_blocked', async () => {  // Tes: logShowsCaptcha mengenali reason atau verdict captcha_blocked
  const { logShowsCaptcha } = await import('../services/apply-channel.js')  // Impor dinamis fungsi
  assert.equal(logShowsCaptcha({ reason: 'captcha_blocked' }), true)  // reason captcha_blocked: benar
  assert.equal(logShowsCaptcha({ submit_check: { verdict: 'captcha_blocked' } }), true)  // verdict captcha_blocked: benar
  assert.equal(logShowsCaptcha({ submit_check: { verdict: 'confirmed' } }), false)  // verdict confirmed: salah
  assert.equal(logShowsCaptcha(null), false)  // null: salah
})
