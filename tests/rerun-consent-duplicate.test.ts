// Tes integrasi ringan untuk api/routes/approval.ts (rerun dan extension-consent) dan services/duplicate-application-guard.ts: pencegahan lamaran ganda.
// Jenis: Fastify sungguhan + database ekstensi palsu (extension-test-db), app.inject tanpa port. Jalankan: npx tsx --test tests/rerun-consent-duplicate.test.ts
// Latar: dua rute yang menjadwalkan ulang persetujuan harus memakai penjaga lamaran ganda yang sama dengan approve (fail closed bila gagal membaca). Padanan Laravel: feature test dengan assertStatus(409) dan database sqlite memori.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { approvalRoutes } from '../api/routes/approval.js'  // plugin rute persetujuan
import { duplicateReplyForApproval } from '../services/duplicate-application-guard.js'  // penjaga lamaran ganda yang diuji langsung
import { makeExtensionTestDb, USER_ID, OTHER_USER_ID } from './extension-test-db.js'  // database palsu, ID pengguna, dan ID pengguna lain

/**
 * `POST /api/approvals/:id/rerun` dan `POST /api/approvals/:id/extension-consent` mengantrekan lagi persetujuan yang sudah
 * disetujui. Keduanya harus memakai penjaga lamaran ganda yang sama dengan `approve` dan `authorize-submit` (409
 * `already_applied`, fail closed), serta tetap menolak persetujuan yang kedaluwarsa atau sudah dipakai kirim.
 */

const FUTURE = new Date(Date.now() + 3600_000).toISOString()  // persetujuan masih berlaku
const PAST = new Date(Date.now() - 3600_000).toISOString()  // persetujuan sudah kedaluwarsa
const APPROVAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa0001'  // ID persetujuan tetap
const JOB = '22222222-2222-4222-8222-222222222301'  // lowongan utama
const JOB_SAME_COMPANY = '22222222-2222-4222-8222-222222222302'  // lowongan di perusahaan sama (posisi lain)
const JOB_OTHER_COMPANY = '22222222-2222-4222-8222-222222222303'  // lowongan di perusahaan lain
const JOB_SAME_POSITION = '22222222-2222-4222-8222-222222222304'  // lowongan dengan posisi sama di perusahaan sama (ID beda)

// Data lowongan fiktif: empat lowongan untuk berbagai kombinasi perusahaan dan posisi.
const jobs = [
  { id: JOB, title: 'Backend Engineer', company: 'Acme', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/1', description: '' },
  { id: JOB_SAME_COMPANY, title: 'Data Engineer', company: 'PT Acme Tbk', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/2', description: '' },
  { id: JOB_OTHER_COMPANY, title: 'Analyst', company: 'Initech', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/3', description: '' },
  { id: JOB_SAME_POSITION, title: 'Backend Engineer', company: 'PT Acme Tbk', platform_source: 'jobstreet', external_url: 'https://id.jobstreet.com/id/job/4', description: '' },
]

// Pabrik: satu persetujuan approved untuk kanal ekstensi (bisa ditimpa).
const approval = (over: Record<string, any> = {}) => ({
  id: APPROVAL,
  user_id: USER_ID,
  job_id: JOB,
  application_id: 'app-1',
  job_title: 'Backend Engineer',
  company: 'Acme',
  platform: 'jobstreet',
  status: 'approved',
  apply_channel: 'extension',
  expires_at: FUTURE,
  ...over,
})

// Pabrik: satu lamaran sudah terkirim (submitted) di perusahaan lain.
const sentApp = (over: Record<string, any> = {}) => ({
  id: 'app-sent',
  user_id: USER_ID,
  job_id: JOB_OTHER_COMPANY,
  status: 'submitted',
  submitted_at: '2026-11-20T03:00:00Z',
  updated_at: '2026-11-20T03:00:00Z',
  ...over,
})

// Pembantu: bangun aplikasi Fastify dengan database palsu berisi data awal dan opsi gagal tertentu.
async function build(seed: Record<string, any[]> = {}, options: Parameters<typeof makeExtensionTestDb>[1] = {}) {
  const store = makeExtensionTestDb(  // database palsu dengan jobs dan satu lamaran pending
    { jobs, ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }], approval_requests: [approval()], ...seed },
    options
  )
  const app = Fastify()
  app.addHook('preHandler', async (req: any) => {  // pengait yang menaruh pengguna palsu di request
    req.user = { id: USER_ID }
  })
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: store.db, guard: { checkActionRateLimit: async () => ({ allowed: true }) as any } })  // daftarkan rute persetujuan dengan penjaga kuota palsu
  return { store, app }
}

// Pembantu: panggil rute rerun dan extension-consent.
const rerun = (app: any) => app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/rerun`, payload: {} })
const consent = (app: any) => app.inject({ method: 'POST', url: `/api/approvals/${APPROVAL}/extension-consent`, payload: {} })
// Pembantu: ambil tugas antrean untuk persetujuan ini.
const queued = (store: any) => store.tables.automation_queue.filter((r: any) => r.payload?.approval_request_id === APPROVAL)

// Pengulangan: setiap tes di bawah dijalankan untuk kedua rute (rerun dan extension-consent), seperti data provider PHPUnit.
for (const [name, call] of [
  ['rerun', rerun],
  ['extension-consent', consent],
] as const) {
  // Perilaku: lowongan sama yang sudah terkirim ditolak 409 already_applied dan tidak ada tugas antrean.
  test(`${name}: lowongan sama yang sudah terkirim = 409 already_applied, tidak ada antrean`, async () => {
    const { store, app } = await build({ ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB })] })  // bangun dengan lamaran terkirim untuk lowongan yang sama
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 409, res.body)  // 409 Conflict
    assert.equal(res.json().code, 'already_applied')  // kode already_applied
    assert.match(res.json().error, /sudah mengirim lamaran ke Acme/)  // pesan menyebut perusahaan
    assert.equal(queued(store).length, 0)  // antrean kosong
  })

  // Perilaku: posisi sama di perusahaan sama (beda job_id) yang sudah terkirim juga ditolak 409.
  test(`${name} (UAT-065): posisi sama di perusahaan sama (beda job_id) yang sudah terkirim = 409 already_applied`, async () => {
    const { store, app } = await build({  // bangun dengan lamaran terkirim di lowongan lain berposisi sama
      ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB_SAME_POSITION, status: 'follow_up' })],
    })
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 409, res.body)  // 409 Conflict
    assert.equal(res.json().code, 'already_applied')  // kode already_applied
    assert.equal(queued(store).length, 0)  // antrean kosong
  })

  // Perilaku: perusahaan sama dengan posisi berbeda boleh masuk antrean.
  test(`${name} (UAT-065): perusahaan sama dengan posisi berbeda diperbolehkan masuk antrean`, async () => {
    const { store, app } = await build({  // lamaran terkirim di posisi lain perusahaan sama
      ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' }, sentApp({ job_id: JOB_SAME_COMPANY, status: 'follow_up' })],
    })
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    assert.equal(queued(store).length, 1)  // satu tugas antrean
  })

  // Perilaku: perusahaan lain, draf, dan lamaran pengguna lain tidak menghalangi.
  test(`${name}: perusahaan lain, draf, dan lamaran pengguna lain tidak menghalangi`, async () => {
    const { store, app } = await build({  // tiga lamaran pengganggu
      ai_applications: [
        { id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'pending_approval' },  // lamaran milik persetujuan ini sendiri
        sentApp({ id: 'a-other-company' }),  // terkirim di perusahaan lain
        sentApp({ id: 'a-draft', job_id: JOB_SAME_COMPANY, status: 'draft' }),  // draf di perusahaan sama
        sentApp({ id: 'a-foreign', job_id: JOB, user_id: OTHER_USER_ID }),  // terkirim milik pengguna lain
      ],
    })
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    assert.equal(queued(store).length, 1)  // satu tugas antrean
  })

  // Perilaku: lamaran milik persetujuan ini sendiri tidak dihitung ganda.
  test(`${name}: baris lamaran milik persetujuan ini sendiri tidak dihitung ganda`, async () => {
    const { store, app } = await build({ ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: JOB, status: 'submitted', submitted_at: '2026-11-20T03:00:00Z' }] })  // hanya lamaran pending milik persetujuan ini
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 200, res.body)  // 200 OK
    assert.equal(queued(store).length, 1)  // satu tugas antrean
  })

  // Perilaku: gagal membaca lamaran ditolak 500 duplicate_check_failed (fail closed); tidak ada antrean.
  test(`${name}: gagal membaca lamaran = ditolak 500 duplicate_check_failed (fail closed), tidak ada antrean`, async () => {
    const { store, app } = await build({}, { failTables: { ai_applications: { code: '57014', message: 'timeout' } } })  // paksa tabel ai_applications timeout
    const res = await call(app)  // panggil rute
    assert.equal(res.statusCode, 500, res.body)  // 500
    assert.equal(res.json().code, 'duplicate_check_failed')  // kode duplicate_check_failed
    assert.equal(queued(store).length, 0)  // antrean kosong
  })

  // Perilaku: persetujuan kedaluwarsa dan yang sudah dipakai kirim ditolak sebelum antrean.
  test(`${name}: persetujuan kedaluwarsa dan yang sudah dipakai kirim tetap ditolak sebelum antre (kanal ekstensi)`, async () => {
    const expired = await build({ approval_requests: [approval({ expires_at: PAST })] })  // persetujuan kedaluwarsa
    assert.equal((await call(expired.app)).statusCode, 410)  // 410 Gone
    assert.equal(queued(expired.store).length, 0)  // antrean kosong

    const used = await build({  // log kirim sukses untuk persetujuan ini
      application_logs: [{ id: 'l1', user_id: USER_ID, status: 'success', details: { approval_request_id: APPROVAL } }],
    })
    assert.equal((await call(used.app)).statusCode, 409)  // 409
    assert.equal(queued(used.store).length, 0)  // antrean kosong

    const unverified = await build({  // log kirim belum terverifikasi
      application_logs: [{ id: 'l2', user_id: USER_ID, status: 'submit_unverified', details: { approval_request_id: APPROVAL } }],
    })
    assert.equal((await call(unverified.app)).statusCode, 409)  // 409
    assert.equal(queued(unverified.store).length, 0)  // antrean kosong

    const closed = await build({  // log tidak lengkap yang sudah ditutup
      application_logs: [{ id: 'l3', user_id: USER_ID, status: 'incomplete', details: { approval_request_id: APPROVAL, reason: 'user_closed' } }],
    })
    assert.equal((await call(closed.app)).statusCode, 409)  // 409
    assert.equal(queued(closed.store).length, 0)  // antrean kosong
  })
}

// Perilaku: penjaga langsung: tanpa lowongan dan perusahaan lolos; posisi sama ditolak 409 lewat job_id atau nama.
test('duplicateReplyForApproval: tanpa lowongan dan tanpa perusahaan lolos; posisi sama dari lowongan menang atas nama di persetujuan', async () => {
  const { store } = await build({ ai_applications: [sentApp({ job_id: JOB_SAME_POSITION })] })  // lamaran terkirim untuk posisi sama
  assert.equal(await duplicateReplyForApproval(store.db, USER_ID, {}), null)  // tanpa lowongan dan perusahaan: lolos (null)
  // Nama di persetujuan salah ketik, tetapi lowongannya milik Acme + Backend Engineer: tetap dikenali ganda lewat tabel jobs.
  const viaJob = await duplicateReplyForApproval(store.db, USER_ID, { job_id: JOB, company: 'Nama Salah', job_title: 'Judul Salah' })  // lewat job_id
  assert.equal(viaJob?.status, 409)  // 409
  assert.equal(viaJob?.body.code, 'already_applied')  // kode already_applied
  // Tanpa lowongan, perusahaan + judul posisi dari persetujuan dipakai; judul berbeda lolos.
  const viaName = await duplicateReplyForApproval(store.db, USER_ID, { company: 'Acme', job_title: 'Backend Engineer' })  // lewat nama perusahaan dan judul
  assert.equal(viaName?.status, 409)  // 409
  assert.equal(await duplicateReplyForApproval(store.db, USER_ID, { company: 'Acme', job_title: 'Data Engineer' }), null)
})

// Perilaku: galat membaca jobs juga fail closed.
test('duplicateReplyForApproval: galat membaca jobs juga fail closed', async () => {
  const { store } = await build({}, { failTables: { jobs: { code: '57014', message: 'timeout' } } })  // paksa tabel jobs timeout
  const reply = await duplicateReplyForApproval(store.db, USER_ID, { job_id: JOB, company: 'Acme' })  // panggil penjaga
  assert.equal(reply?.status, 500)  // 500
  assert.equal(reply?.body.code, 'duplicate_check_failed')  // kode duplicate_check_failed
})
