// Tes integrasi: saat persetujuan dibuat (POST /api/approvals) atau disetujui, kanal eksekusi (worker, extension, email langsung, manual) harus ditentukan oleh satu fungsi yang sama.
// Source yang dites: services/apply-channel.ts dan api/routes/approval.ts. Database dipalsukan dengan FakeDb; antrean dipalsukan dengan objek yang hanya mencatat panggilan.
// Padanan Laravel: feature test yang memakai Queue::fake() dan database sqlite in-memory. Jalankan: npx tsx --test tests/approval-channel-create.test.ts
import { test } from 'node:test'  // node:test: test runner bawaan Node (padanan PHPUnit)
import assert from 'node:assert/strict'  // assert/strict: kumpulan pengecekan, assert.equal membandingkan dengan ===
import Fastify from 'fastify'  // Fastify dipakai tanpa menyalakan server; permintaan dikirim lewat app.inject
import { approvalRoutes } from '../api/routes/approval.js'  // Plugin route persetujuan yang dites
import { FakeDb } from './helpers/fakeDb.js'  // Database Supabase palsu di memori
import {
  approvalChannelColumn,  // Menghitung nilai kolom apply_channel untuk target
  approvalDispatchTarget,  // Menentukan target eksekusi dari klasifikasi
  classifyJobChannel,  // Mengklasifikasikan lowongan ke kanal
  decideApprovalDispatch,  // Satu fungsi keputusan yang dibaca dari DB
} from '../services/apply-channel.js'  // Sumber impor: ../services/apply-channel.js

/**
 * BL-018 (kambuh 3 Desember 2026): persetujuan Dealls tercatat apply_channel = 'worker' padahal modal menulis
 * "Portal · Butuh Ekstensi". Sebab: kolom approval_requests.apply_channel bernilai bawaan 'worker' (NOT NULL), POST
 * /api/approvals tidak menulisnya, dan kanal baru diputuskan saat Setujui. Baris pending portal login karena itu selalu
 * tampak 'worker'. Sekarang kanal diputuskan sejak dibuat, dengan fungsi yang sama dengan Setujui.
 *
 * Bentuk baris asli: persetujuan cac42502 (status pending, platform dealls, apply_channel worker) dan lowongannya
 * 32f715e9 (platform_source dealls, source_type portal, external_url di dealls.com).
 */
const U1 = '11111111-1111-4111-8111-111111111111'
const JOB_ARTRA = '32f715e9-4878-4dcf-89f0-f56b809313b0'  // ID lowongan Artra (data asli bentuk production)
const APPROVAL_ARTRA = 'cac42502-6124-4747-bb20-87257a9cfbf0'  // ID persetujuan Artra

const ARTRA_JOB = {  // Fixture lowongan Dealls milik PT Artra
  id: JOB_ARTRA,
  title: 'QA Engineer [Internship for maternity leave]',
  company: 'PT Artra Intra Teknologi',
  platform_source: 'dealls',  // Sumber portal dealls (butuh login, jadi lewat ekstensi)
  external_url: 'https://dealls.com/loker/qa-engineer-internship-for-maternity~pt-artra-intra-teknologi',
  source_type: 'portal',  // Tipe sumber portal
  visibility: 'public',  // Publik
  description: 'QA Engineer [Internship for maternity leave] — PT Artra Intra Teknologi',
}

const GREENHOUSE_JOB = {  // Fixture lowongan Greenhouse (ATS publik, jalur worker)
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Backend Engineer',
  company: 'PT Uji',  // Perusahaan uji
  platform_source: 'greenhouse',  // Sumber greenhouse
  external_url: 'https://boards.greenhouse.io/acme/jobs/1',
  visibility: 'public',
}

async function buildApp(db: FakeDb, queued: string[] = []) {  // Membangun app Fastify uji; queued mencatat urutan antrean
  const app = Fastify({ logger: false })  // Instance tanpa log
  app.addHook('preHandler', async (req: any) => {  // Pengganti middleware auth: langsung isi req.user (padanan actingAs)
    req.user = { id: U1, email: 'hans@example.id' }  // Pengguna uji
  })
  const queue: any = {  // Antrean palsu (mock): hanya mencatat, tidak menyentuh Redis asli
    addApprovedApplyJob: async (_u: string, id: string) => (queued.push(`worker:${id}`), { id: `q-w-${id}` }),  // Antre ke worker, catat 'worker:id'
    addApprovedExtensionApplyJob: async (_u: string, id: string) => (queued.push(`extension:${id}`), { id: `q-e-${id}` }),  // Antre ke ekstensi, catat 'extension:id'
  }
  await app.register(approvalRoutes, { prefix: '/api/approvals', db, queue, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route dengan db dan antrean palsu
  return app  // Kembalikan app
}

const create = (app: any, job: typeof ARTRA_JOB | typeof GREENHOUSE_JOB, platform: string) =>  // Pembantu: kirim POST pembuatan persetujuan
  app.inject({  // Permintaan palsu ke route
    method: 'POST',  // Metode POST
    url: '/api/approvals',  // Rute pembuatan
    payload: {  // Isi permintaan
      job_id: job.id,  // ID lowongan
      job_title: job.title,  // Judul
      company: job.company,  // Perusahaan
      platform,  // Platform portal
      cover_letter: 'Surat lengkap.',  // Surat lamaran
      answers: [{ question: 'Nama lengkap', answer: 'Hans Gunawan', confidence: 0.9, needs_review: false, source: 'rule' }],
    },
  })

test('bentuk baris Artra: label "Portal · Butuh Ekstensi" dan target eksekusi "extension" berasal dari satu klasifikasi', () => {  // Tes: klasifikasi baris Artra menghasilkan satu kanal, extension, yang dipakai untuk label dan target (satu sumber kebenaran)
  const c = classifyJobChannel(ARTRA_JOB as any)  // Klasifikasikan lowongan Artra
  assert.equal(c.channel, 'auth_portal')  // Kanal portal berlogin
  assert.equal(c.extensionSupported, true)  // Ekstensi didukung
  assert.equal(c.manualOnly, false)  // Tidak hanya manual
  assert.equal(approvalDispatchTarget(c), 'extension')  // Target eksekusi ekstensi
  assert.equal(approvalChannelColumn(approvalDispatchTarget(c)), 'extension')  // Kolom DB ikut bernilai extension
})

test('approvalChannelColumn: hanya worker dan extension yang boleh masuk kolom (CHECK); email_direct dan manual tidak ditulis', () => {  // Tes: hanya worker dan extension yang boleh masuk kolom (ada CHECK constraint di DB); kanal lain menghasilkan null
  assert.equal(approvalChannelColumn('worker'), 'worker')  // worker diterima
  assert.equal(approvalChannelColumn('extension'), 'extension')  // extension diterima
  assert.equal(approvalChannelColumn('email_direct'), null)  // email_direct bukan nilai kolom
  assert.equal(approvalChannelColumn('manual'), null)  // manual bukan nilai kolom
})

test('POST /api/approvals: persetujuan Dealls Artra langsung dibuat dengan apply_channel = extension (bukan bawaan worker)', async () => {  // Tes: persetujuan Dealls dibuat langsung dengan apply_channel extension, bukan worker bawaan
  const db = new FakeDb({ jobs: [ARTRA_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })  // Database palsu dengan lowongan Artra
  const app = await buildApp(db)  // Bangun app
  const res = await create(app, ARTRA_JOB, 'dealls')  // Buat persetujuan
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(res.json().status, 'pending')  // Status pending
  assert.equal(res.json().apply_channel, 'extension')  // Kanal di respons: extension
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')  // Kanal tersimpan di baris DB
  await app.close()  // Tutup app agar tes tidak menggantung
})

test('POST /api/approvals: ATS publik (Greenhouse) tidak menulis kanal, jadi tetap nilai bawaan worker', async () => {  // Tes: ATS publik tidak menulis kolom kanal, jadi memakai nilai bawaan worker dari DB
  const db = new FakeDb({ jobs: [GREENHOUSE_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })  // Database palsu dengan lowongan Greenhouse
  const app = await buildApp(db)  // Bangun app
  const res = await create(app, GREENHOUSE_JOB, 'greenhouse')  // Buat persetujuan
  assert.equal(res.statusCode, 200)  // 200 OK
  const insert = db.writes.find((w) => w.table === 'approval_requests' && w.op === 'insert')!  // Ambil payload INSERT yang direkam FakeDb
  assert.equal('apply_channel' in insert.payload, false, 'worker adalah nilai bawaan kolom, tidak perlu ditulis')  // Kolom apply_channel tidak ikut ditulis
  await app.close()  // Tutup app
})

test('POST /api/approvals: kolom apply_channel belum ada di database lama, pembuatan tetap berhasil tanpa kolom itu', async () => {  // Tes: database lama belum punya kolom apply_channel (galat Postgres 42703), pembuatan tetap berhasil tanpa kolom itu
  class OldSchemaDb extends FakeDb {  // Subkelas FakeDb yang meniru skema lama
    from(table: string) {  // Bungkus from()
      const q: any = super.from(table)  // Query builder asli
      if (table !== 'approval_requests') return q  // Tabel lain dibiarkan
      const insert = q.insert.bind(q)  // Simpan insert asli
      q.insert = (payload: any) => {  // Insert palsu
        if (payload && 'apply_channel' in payload) {  // Bila payload memuat apply_channel
          const failing: any = { select: () => Promise.resolve({ data: null, error: { code: '42703', message: 'column "apply_channel" of relation "approval_requests" does not exist' } }) }  // Balas galat kolom tidak ada
          return failing  // Kembalikan hasil gagal
        }
        return insert(payload)  // Selain itu insert normal
      }
      return q  // Kembalikan query builder
    }
  }
  const db = new OldSchemaDb({ jobs: [ARTRA_JOB], approval_requests: [], profiles: [], user_automation_settings: [] })  // Database skema lama
  const app = await buildApp(db)  // Bangun app
  const res = await create(app, ARTRA_JOB, 'dealls')  // Buat persetujuan
  assert.equal(res.statusCode, 200)  // Tetap 200
  assert.equal(db.tables.approval_requests.length, 1)  // Satu baris tersimpan
  await app.close()  // Tutup app
})

test('decideApprovalDispatch: fungsi yang sama untuk dibuat dan disetujui memberi target yang sama untuk portal, ATS, email, dan LinkedIn', async () => {  // Tes: fungsi decideApprovalDispatch memberi target yang sama untuk tiap jenis lowongan dan jatuh ke worker bila DB gagal
  const jobs = [  // Daftar lowongan beserta target yang diharapkan
    { job: ARTRA_JOB, want: 'extension' },  // Dealls: ekstensi
    { job: { ...ARTRA_JOB, id: 'a1', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/95902222' }, want: 'extension' },
    { job: { ...ARTRA_JOB, id: 'a2', platform_source: 'glints', external_url: 'https://glints.com/id/opportunities/jobs/x/123' }, want: 'extension' },
    { job: GREENHOUSE_JOB, want: 'worker' },  // Greenhouse: worker
    { job: { ...ARTRA_JOB, id: 'a3', platform_source: 'linkedin', external_url: 'https://www.linkedin.com/jobs/view/1' }, want: 'manual' },
    { job: { ...ARTRA_JOB, id: 'a4', platform_source: 'web', external_url: null, description: 'Kirim CV ke hrd@artra.example.id' }, want: 'email_direct' },
  ]
  for (const { job, want } of jobs) {  // Ulangi untuk tiap lowongan
    const db = new FakeDb({ jobs: [job], application_logs: [] })  // Database palsu per lowongan
    assert.equal(await decideApprovalDispatch(db as any, U1, job.id), want, `${job.platform_source}`)  // Target harus sama dengan yang diharapkan
  }
  // lowongan tidak ditemukan atau galat baca: cadangan worker, sama seperti perilaku Setujui sebelumnya
  assert.equal(await decideApprovalDispatch(new FakeDb({ jobs: [] }) as any, U1, 'tidak-ada'), 'worker')
  const broken = new FakeDb({ jobs: [ARTRA_JOB] })  // Database yang gagal membaca
  broken.failOn('jobs', 'select', 'boom')  // Paksa select jobs gagal
  assert.equal(await decideApprovalDispatch(broken as any, U1, JOB_ARTRA), 'worker')  // Bila gagal, aman jatuh ke worker
})

test('Setujui: baris pending Artra bernilai bawaan worker (data lama) diubah ke extension dan diantrekan ke ekstensi', async () => {  // Tes: Setujui baris pending lama (bernilai bawaan worker) mengubah kanal ke extension dan mengantrekan ke ekstensi
  const db = new FakeDb({  // Database palsu
    jobs: [ARTRA_JOB],  // Lowongan Artra
    application_logs: [],  // Belum ada log aplikasi
    approval_requests: [{  // Satu persetujuan pending dengan kanal worker (data lama)
      id: APPROVAL_ARTRA, user_id: U1, job_id: JOB_ARTRA, application_id: null, job_title: ARTRA_JOB.title, company: ARTRA_JOB.company,
      platform: 'dealls', status: 'pending', apply_channel: 'worker', expires_at: new Date(Date.now() + 3_600_000).toISOString(), answers: [],
    }],
  })
  const queued: string[] = []  // Daftar antrean kosong
  const app = await buildApp(db, queued)  // Bangun app
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL_ARTRA}/approve`, payload: {} })  // Setujui persetujuan
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(res.json().apply_channel, 'extension')  // Respons memberi kanal extension
  assert.deepEqual(queued, [`extension:${APPROVAL_ARTRA}`])  // Hanya antrean ekstensi yang terisi
  assert.equal(db.tables.approval_requests[0].apply_channel, 'extension')  // Baris DB dikoreksi ke extension
  await app.close()  // Tutup app
})

test('Setujui: baris dibuat sebagai extension tetapi lowongannya kini email langsung, kanal dikembalikan ke worker dan tidak diantrekan', async () => {  // Tes: baris bertanda extension tetapi lowongan kini email langsung, maka kanal dikembalikan ke worker dan tidak diantrekan
  const emailJob = { ...ARTRA_JOB, id: 'a9', platform_source: 'web', external_url: null, description: 'Kirim CV ke hrd@artra.example.id' }  // Lowongan berisi alamat email di deskripsi
  const db = new FakeDb({  // Database palsu
    jobs: [emailJob],  // Lowongan email
    application_logs: [],  // Belum ada log
    approval_requests: [{  // Persetujuan pending bertanda extension
      id: APPROVAL_ARTRA, user_id: U1, job_id: 'a9', application_id: null, job_title: emailJob.title, company: emailJob.company,
      platform: 'web', status: 'pending', apply_channel: 'extension', expires_at: new Date(Date.now() + 3_600_000).toISOString(), answers: [],
    }],
  })
  const queued: string[] = []  // Antrean kosong
  const app = await buildApp(db, queued)  // Bangun app
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL_ARTRA}/approve`, payload: {} })  // Setujui
  assert.equal(res.statusCode, 200)  // 200 OK
  assert.equal(res.json().apply_channel, 'email_direct')  // Kanal di respons email_direct
  assert.deepEqual(queued, [])  // Tidak ada yang diantrekan
  assert.equal(db.tables.approval_requests[0].apply_channel, 'worker')  // Kolom DB kembali ke worker
  await app.close()  // Tutup app
})
