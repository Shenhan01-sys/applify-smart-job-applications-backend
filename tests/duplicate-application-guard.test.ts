// Tes unit dan integrasi untuk services/duplicate-application-guard (normalizeCompanyName, normalizeJobTitle, findSubmittedDuplicate, duplicateApplicationMessage) dan penggunaannya di route /api/extension/authorize-submit dan /api/approvals/:id/approve.
// Aturan: satu lamaran per posisi per perusahaan. Posisi berbeda di perusahaan yang sama boleh. Lamaran yang sudah terkirim tidak dikirim lagi, dan galat database membuat pengiriman ditolak (fail closed).
// Database dipalsukan dengan makeExtensionTestDb dan FakeDb, antrean dengan objek pencatat. Padanan Laravel: unique rule pada FormRequest dan feature test. Jalankan: npx tsx --test tests/duplicate-application-guard.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts
import { approvalRoutes } from '../api/routes/approval.js'  // Impor approvalRoutes dari ../api/routes/approval.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID, OTHER_USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID, OTHER... dari ./extension-test-db.js
import {  // Impor fungsi penjaga dan pembantu tes
  DuplicateCheckError,  // Impor DuplicateCheckError
  duplicateApplicationMessage,  // Impor duplicateApplicationMessage
  findSubmittedDuplicate,  // Impor findSubmittedDuplicate
  formatIndonesianDate,  // Impor formatIndonesianDate
  normalizeCompanyName,  // Impor normalizeCompanyName
  normalizeJobTitle,  // Impor normalizeJobTitle
} from '../services/duplicate-application-guard.js'  // Sumber impor: ../services/duplicate-application-guard.js

/**
 * Penjaga lamaran ganda (UAT-065 / REQ-072): satu pengguna tidak mengirim dua kali ke lowongan/posisi yang sama
 * (`job_id` sama, atau perusahaan + judul posisi dinormalkan sama). Posisi berbeda di perusahaan yang sama diizinkan.
 * Dipasang di `authorize-submit` ekstensi dan `POST /api/approvals/:id/approve`.
 */

// ---- normalizeCompanyName --------------------------------------------------------------------------------

// Tes: contoh dari audit (nama perusahaan beda tulis) menjadi sama setelah dinormalkan
test('normalizeCompanyName: contoh dari audit menjadi sama', () => {
  assert.equal(normalizeCompanyName('GoTo Group'), normalizeCompanyName('GoToGroup'))  // Cek: normalizeCompanyName('GoTo Group') sama dengan normalizeCompanyName('GoToGroup')
  assert.equal(normalizeCompanyName('GoTo Group'), 'goto')  // Cek: normalizeCompanyName('GoTo Group') sama dengan 'goto'
  assert.equal(normalizeCompanyName('Amar Bank'), 'amarbank')  // Cek: normalizeCompanyName('Amar Bank') sama dengan 'amarbank'
  assert.equal(normalizeCompanyName('Amar Bank'), normalizeCompanyName('AmarBank'))  // Cek: normalizeCompanyName('Amar Bank') sama dengan normalizeCompanyName('AmarBank')
  assert.equal(normalizeCompanyName('Cermati.com'), 'cermati')  // Cek: normalizeCompanyName('Cermati.com') sama dengan 'cermati'
  assert.equal(normalizeCompanyName('Cermati.com'), normalizeCompanyName('Cermati'))  // Cek: normalizeCompanyName('Cermati.com') sama dengan normalizeCompanyName('Cermati')
})

// Tes: kata badan usaha, career, domain, aksen, dan tanda baca dibuang
test('normalizeCompanyName: kata badan usaha, career, domain, aksen, dan tanda baca dibuang', () => {
  assert.equal(normalizeCompanyName('PT Bank Jago Tbk.'), 'bankjago')  // Cek: normalizeCompanyName('PT Bank Jago Tbk.') sama dengan 'bankjago'
  assert.equal(normalizeCompanyName('PT. Bank Jago, Tbk'), 'bankjago')  // Cek: normalizeCompanyName('PT. Bank Jago, Tbk') sama dengan 'bankjago'
  assert.equal(normalizeCompanyName('Acme Inc.'), 'acme')  // Cek: normalizeCompanyName('Acme Inc.') sama dengan 'acme'
  assert.equal(normalizeCompanyName('Acme Ltd'), 'acme')  // Cek: normalizeCompanyName('Acme Ltd') sama dengan 'acme'
  assert.equal(normalizeCompanyName('Shopee Careers'), 'shopee')  // Cek: normalizeCompanyName('Shopee Careers') sama dengan 'shopee'
  assert.equal(normalizeCompanyName('Shopee Career'), 'shopee')  // Cek: normalizeCompanyName('Shopee Career') sama dengan 'shopee'
  assert.equal(normalizeCompanyName('ShopeeCareers'), 'shopee')  // Cek: normalizeCompanyName('ShopeeCareers') sama dengan 'shopee'
  assert.equal(normalizeCompanyName('Kita.id'), 'kita')  // Cek: normalizeCompanyName('Kita.id') sama dengan 'kita'
  assert.equal(normalizeCompanyName('Kita.co.id'), 'kita')  // Cek: normalizeCompanyName('Kita.co.id') sama dengan 'kita'
  assert.equal(normalizeCompanyName('Société Générale'), 'societegenerale')  // Cek: normalizeCompanyName('Société Générale') sama dengan 'societegenerale'
  assert.equal(normalizeCompanyName('  GOTO   group '), 'goto')  // Cek: normalizeCompanyName(' GOTO group ') sama dengan 'goto'
})

// Tes: perusahaan berbeda tetap berbeda, termasuk nama yang memuat kata buangan di dalamnya
test('normalizeCompanyName: perusahaan berbeda tetap berbeda, termasuk nama yang memuat kata buangan di dalamnya', () => {
  assert.notEqual(normalizeCompanyName('Amar Bank'), normalizeCompanyName('Bank Jago'))  // Cek: normalizeCompanyName('Amar Bank') tidak sama dengan normalizeCompanyName('Bank Jago')
  assert.notEqual(normalizeCompanyName('GoTo'), normalizeCompanyName('Gojek'))  // Cek: normalizeCompanyName('GoTo') tidak sama dengan normalizeCompanyName('Gojek')
  assert.equal(normalizeCompanyName('Zinc'), 'zinc')  // Cek: normalizeCompanyName('Zinc') sama dengan 'zinc'
  assert.equal(normalizeCompanyName('Ptolemy'), 'ptolemy')  // Cek: normalizeCompanyName('Ptolemy') sama dengan 'ptolemy'
  assert.equal(normalizeCompanyName('Incubator'), 'incubator')  // Cek: normalizeCompanyName('Incubator') sama dengan 'incubator'
  assert.equal(normalizeCompanyName('Groupon'), 'groupon')  // Cek: normalizeCompanyName('Groupon') sama dengan 'groupon'
  assert.equal(normalizeCompanyName('Careerbuilder'), 'careerbuilder')  // Cek: normalizeCompanyName('Careerbuilder') sama dengan 'careerbuilder'
})

// Tes: nama yang habis dibuang memakai bentuk tersambung; bukan string menghasilkan kosong
test('normalizeCompanyName: nama yang habis dibuang memakai bentuk tersambung; bukan string menghasilkan kosong', () => {
  assert.equal(normalizeCompanyName('Group'), 'group')  // Cek: normalizeCompanyName('Group') sama dengan 'group'
  assert.equal(normalizeCompanyName('PT'), 'pt')  // Cek: normalizeCompanyName('PT') sama dengan 'pt'
  assert.equal(normalizeCompanyName(''), '')  // Cek: normalizeCompanyName('') sama dengan ''
  assert.equal(normalizeCompanyName('   '), '')  // Cek: normalizeCompanyName(' ') sama dengan ''
  assert.equal(normalizeCompanyName(null), '')  // Cek: normalizeCompanyName(null) sama dengan ''
  assert.equal(normalizeCompanyName(undefined), '')  // Cek: normalizeCompanyName(undefined) sama dengan ''
  assert.equal(normalizeCompanyName(42), '')  // Cek: normalizeCompanyName(42) sama dengan ''
})

// ---- tanggal dan pesan -----------------------------------------------------------------------------------

// Tes: tanggal WIB berbahasa Indonesia; tidak terbaca menghasilkan kosong
test('formatIndonesianDate: tanggal WIB berbahasa Indonesia; tidak terbaca = kosong', () => {
  assert.equal(formatIndonesianDate('2026-11-28T10:00:00Z'), '28 November 2026')  // Cek: formatIndonesianDate('2026-11-28T10:00:00Z') sama dengan '28 November 2026'
  // 20:00 UTC = 03:00 WIB hari berikutnya
  assert.equal(formatIndonesianDate('2026-11-28T20:00:00Z'), '29 November 2026')
  assert.equal(formatIndonesianDate('2026-01-05T00:00:00Z'), '5 Januari 2026')  // Cek: formatIndonesianDate('2026-01-05T00:00:00Z') sama dengan '5 Januari 2026'
  assert.equal(formatIndonesianDate(null), '')  // Cek: formatIndonesianDate(null) sama dengan ''
  assert.equal(formatIndonesianDate('bukan tanggal'), '')  // Cek: formatIndonesianDate('bukan tanggal') sama dengan ''
})

// Tes: kalimat penolakan Indonesia sesuai spesifikasi
test('duplicateApplicationMessage: kalimat Indonesia sesuai spesifikasi', () => {
  const match = { kind: 'same_company', applicationId: 'a', jobId: 'j', company: 'GoTo', submittedAt: '2026-11-28T10:00:00Z' } as const  // Data kecocokan contoh
  assert.equal(
    duplicateApplicationMessage(match, 'GoTo Group'),
    'Kamu sudah mengirim lamaran ke GoTo Group pada 28 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(
    duplicateApplicationMessage(match, ''),
    'Kamu sudah mengirim lamaran ke GoTo pada 28 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(
    duplicateApplicationMessage({ ...match, submittedAt: null }, 'GoTo'),
    'Kamu sudah mengirim lamaran ke GoTo sebelumnya. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
})

// ---- findSubmittedDuplicate ------------------------------------------------------------------------------

// Membuat database palsu berisi lowongan dan lamaran contoh
function guardDb() {
  return makeExtensionTestDb({
    jobs: [  // Lowongan
      { id: 'job-a', company: 'GoTo Group', title: 'Backend Engineer' },
      { id: 'job-b', company: 'Amar Bank', title: 'QA Engineer' },
      { id: 'job-c', company: 'Cermati.com', title: 'Software Engineer in Test' },
      { id: '0b1dcd5e-c2a6-4e4e-9aee-65fe5601a8be', company: 'Team Online', title: 'IT Tester (Yogyakarta) - DM division' },
      { id: 'aff83c46-c8dc-40fc-9a9a-28ee40118a93', company: 'Team Online', title: 'Java Developer' },
    ],
    ai_applications: [  // Lamaran: terkirim, draf, dibalas, milik pengguna lain
      { id: 'app-a', user_id: USER_ID, job_id: 'job-a', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
      { id: 'app-b', user_id: USER_ID, job_id: 'job-b', status: 'draft', updated_at: '2026-11-21T03:00:00Z' },
      { id: 'app-c', user_id: USER_ID, job_id: 'job-c', status: 'responded', submitted_at: '2026-11-10T03:00:00Z', updated_at: '2026-11-22T03:00:00Z' },
      { id: 'app-o', user_id: OTHER_USER_ID, job_id: 'job-b', status: 'submitted', submitted_at: '2026-11-19T03:00:00Z', updated_at: '2026-11-19T03:00:00Z' },
      { id: '2ec9d20e-99e8-4e5a-809a-caf1dd202313', user_id: USER_ID, job_id: '0b1dcd5e-c2a6-4e4e-9aee-65fe5601a8be', status: 'submitted', submitted_at: '2026-12-04T01:58:47.427Z', updated_at: '2026-12-04T01:58:47.774Z' },
    ],
  })
}

// Tes: judul posisi disamakan huruf besar-kecil, aksen, dan tanda baca
test('normalizeJobTitle: samakan huruf besar-kecil, aksen, dan tanda baca', () => {
  assert.equal(normalizeJobTitle('Software Engineer - Backend'), normalizeJobTitle('software engineer (backend)'))
  assert.notEqual(normalizeJobTitle('Java Developer'), normalizeJobTitle('IT Tester (Yogyakarta) - DM division'))
  assert.equal(normalizeJobTitle(''), '')  // Cek: normalizeJobTitle('') sama dengan ''
  assert.equal(normalizeJobTitle(null), '')  // Cek: normalizeJobTitle(null) sama dengan ''
})

// Tes: lowongan sama yang sudah terkirim dikenali sebagai same_job
test('findSubmittedDuplicate: lowongan sama yang sudah terkirim = same_job', async () => {
  const { db } = guardDb()  // Database contoh
  const m = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-a', company: 'Perusahaan Lain', jobTitle: 'Judul Lain' })  // Panggil findSubmittedDuplicate
  assert.equal(m?.kind, 'same_job')  // Cek: m?.kind sama dengan 'same_job'
  assert.equal(m?.applicationId, 'app-a')  // Cek: m?.applicationId sama dengan 'app-a'
  assert.equal(m?.submittedAt, '2026-11-20T03:00:00Z')  // Cek: m?.submittedAt sama dengan '2026-11-20T03:00:00Z'
})

// Tes: posisi sama di perusahaan sama walau job_id berbeda tetap ditolak
test('findSubmittedDuplicate (UAT-065): posisi sama di perusahaan sama walau job_id berbeda tetap ditolak (same_job)', async () => {
  const { db } = guardDb()  // Database contoh
  const m = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-z', company: 'GoToGroup', jobTitle: 'Backend Engineer' })  // Panggil findSubmittedDuplicate
  assert.equal(m?.kind, 'same_job')  // Cek: m?.kind sama dengan 'same_job'
  assert.equal(m?.applicationId, 'app-a')  // Cek: m?.applicationId sama dengan 'app-a'
  assert.equal(m?.company, 'GoTo Group')  // Cek: m?.company sama dengan 'GoTo Group'
  const cermati = await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-z', company: 'Cermati', jobTitle: 'Software Engineer in Test' })  // Cermati dengan penamaan berbeda
  assert.equal(cermati?.kind, 'same_job')  // Cek: cermati?.kind sama dengan 'same_job'
  assert.equal(cermati?.applicationId, 'app-c', 'status responded berarti sudah terkirim')  // Cek: cermati?.applicationId sama dengan 'app-c' (status responded berarti sudah terkirim)
})

// Tes: posisi berbeda di perusahaan sama (Team Online) tidak dianggap duplikat; data nyata Manatal
test('findSubmittedDuplicate (UAT-065 fixture nyata Manatal): posisi berbeda di perusahaan sama (Team Online IT Tester vs Java Developer) diizinkan', async () => {
  const { db } = guardDb()  // Database contoh
  assert.equal(
    await findSubmittedDuplicate(db, USER_ID, {  // Panggil findSubmittedDuplicate
      jobId: 'aff83c46-c8dc-40fc-9a9a-28ee40118a93',
      company: 'Team Online',
      jobTitle: 'Java Developer',
    }),
    null
  )
  assert.equal(
    await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-z', company: 'GoToGroup', jobTitle: 'Data Engineer' }),  // Panggil findSubmittedDuplicate
    null
  )
})

// Tes: draf tidak dihitung, perusahaan lain lolos, pengguna lain tidak dihitung
test('findSubmittedDuplicate: draf tidak dihitung, perusahaan lain lolos, pengguna lain tidak dihitung', async () => {
  const { db } = guardDb()  // Database contoh
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-b', company: 'Amar Bank', jobTitle: 'QA Engineer' }), null, 'app-b masih draf')  // Cek: app-b masih draf
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-new', company: 'Tokopedia', jobTitle: 'Backend Engineer' }), null)
  // app-o milik pengguna lain ke job-b, tidak boleh memblokir pengguna ini.
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-b', company: 'Amar Bank', jobTitle: 'QA Engineer' }), null)
})

// Tes: baris milik persetujuan yang sedang diperiksa dikecualikan
test('findSubmittedDuplicate: baris milik persetujuan yang diperiksa dikecualikan', async () => {
  const { db } = guardDb()  // Database contoh
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-a', company: 'GoTo Group', jobTitle: 'Backend Engineer', excludeApplicationId: 'app-a' }), null)
})

// Tes: status closed hanya dihitung bila punya submitted_at
test('findSubmittedDuplicate: closed hanya dihitung bila punya submitted_at', async () => {
  const { db, tables } = guardDb()  // Database contoh
  tables.jobs.push({ id: 'job-d', company: 'Bukalapak', title: 'QA' }, { id: 'job-e', company: 'Tokopedia', title: 'QA' })  // Tambah dua lowongan
  tables.ai_applications.push(  // Tambah dua lamaran closed
    { id: 'app-d', user_id: USER_ID, job_id: 'job-d', status: 'closed', submitted_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' },
    { id: 'app-e', user_id: USER_ID, job_id: 'job-e', status: 'closed', submitted_at: null, updated_at: '2026-11-02T00:00:00Z' }
  )
  assert.equal((await findSubmittedDuplicate(db, USER_ID, { jobId: 'x', company: 'Bukalapak', jobTitle: 'QA' }))?.applicationId, 'app-d')
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'x', company: 'Tokopedia', jobTitle: 'QA' }), null)
})

// Tes: nama perusahaan kosong tidak pernah cocok dengan perusahaan lain
test('findSubmittedDuplicate: nama perusahaan kosong tidak pernah cocok dengan perusahaan lain', async () => {
  const { db, tables } = guardDb()  // Database contoh
  tables.jobs.push({ id: 'job-n', company: '', title: 'QA' })  // Lowongan tanpa nama perusahaan
  tables.ai_applications.push({ id: 'app-n', user_id: USER_ID, job_id: 'job-n', status: 'submitted', submitted_at: '2026-11-23T00:00:00Z', updated_at: '2026-11-23T00:00:00Z' })  // Lamaran terkirim untuk lowongan itu
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-x', company: '', jobTitle: 'QA' }), null)
  assert.equal(await findSubmittedDuplicate(db, USER_ID, { jobId: 'job-x', company: null, jobTitle: 'QA' }), null)
})

// Tes: galat database dilempar sebagai DuplicateCheckError (fail closed, tidak diam-diam lolos)
test('findSubmittedDuplicate: galat database dilempar sebagai DuplicateCheckError (fail closed)', async () => {
  const { db } = makeExtensionTestDb({}, { failTables: { ai_applications: { code: 'XX000', message: 'boom' } } })  // Tabel ai_applications dipaksa gagal
  await assert.rejects(() => findSubmittedDuplicate(db, USER_ID, { jobId: 'j', company: 'Acme', jobTitle: 'Backend' }), DuplicateCheckError)  // Harus ditolak dengan galat yang diharapkan
  const second = makeExtensionTestDb(  // Skenario kedua: tabel jobs gagal
    { ai_applications: [{ id: 'a', user_id: USER_ID, job_id: 'j1', status: 'submitted', updated_at: '2026-11-01T00:00:00Z' }] },
    { failTables: { jobs: { code: 'XX000', message: 'boom' } } }
  )
  await assert.rejects(() => findSubmittedDuplicate(second.db, USER_ID, { jobId: 'j2', company: 'Acme', jobTitle: 'Backend' }), DuplicateCheckError)  // Harus ditolak dengan galat yang diharapkan
})

// ---- authorize-submit ------------------------------------------------------------------------------------

const NOW = new Date('2026-11-23T12:00:00Z')  // Waktu acuan tetap
const FUTURE = '2026-11-24T12:00:00Z'  // Konstanta data uji FUTURE
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const PAGE_URL = 'https://www.kalibrr.com/c/acme/jobs/1/apply'  // Konstanta data uji PAGE_URL

// Menyiapkan database, token, dan pemanggil authorize-submit
async function authorizeSetup(extra: Partial<Record<string, any[]>> = {}) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [  // Persetujuan approved
      { id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, job_title: 'Backend', company: 'Acme' },
    ],
    jobs: [  // Tiga lowongan
      { id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' },
      { id: 'job-2', platform_source: 'kalibrr', title: 'Data Engineer', company: 'Acme Inc.', external_url: 'https://www.kalibrr.com/c/acme/jobs/2' },
      { id: 'job-3', platform_source: 'kalibrr', title: 'Designer', company: 'Beta Corp', external_url: 'https://www.kalibrr.com/c/beta/jobs/3' },
    ],
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' }],  // Lamaran draf milik persetujuan ini
    subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],  // Langganan tier gratis
    ...extra,
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const authorize = () =>  // Pemanggil authorize-submit
    app.inject({
      method: 'POST',
      url: '/api/extension/authorize-submit',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 },
    })
  return { store, authorize }
}

// Tes: lowongan sama sudah terkirim di baris lain menghasilkan 409 already_applied tanpa klaim
test('authorize-submit: lowongan yang sama sudah terkirim di baris lain = 409 already_applied tanpa klaim', async () => {
  const { store, authorize } = await authorizeSetup({  // Data awal dengan lamaran lama terkirim
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-1', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'already_applied')  // Cek: res.json().code sama dengan 'already_applied'
  assert.equal(  // Isi pesan persis
    res.json().error,
    'Kamu sudah mengirim lamaran ke Acme pada 20 November 2026. Lamaran tidak dikirim lagi agar tidak dobel.'
  )
  assert.equal(store.tables.approval_submit_claims.length, 0, 'penolakan terjadi sebelum klaim diambil')  // Cek: store.tables.approval_submit_claims.length sama dengan 0 (penolakan terjadi sebelum klaim diambil)
})

// Tes: perusahaan sama pada posisi berbeda diizinkan, klaim diambil
test('authorize-submit (UAT-065): perusahaan yang sama pada posisi berbeda diizinkan, klaim diambil', async () => {
  const { store, authorize } = await authorizeSetup({  // Panggil authorizeSetup
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-2', status: 'follow_up', submitted_at: '2026-11-18T03:00:00Z', updated_at: '2026-11-22T03:00:00Z' },
    ],
  })
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().authorized, true)  // Cek: res.json().authorized sama dengan true
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
})

// Tes: posisi sama di perusahaan sama (baris jobs kembar beda id) menghasilkan 409 already_applied
test('authorize-submit (UAT-065): posisi sama di perusahaan sama (baris jobs kembar beda id) = 409 already_applied', async () => {
  const { store, authorize } = await authorizeSetup({  // Panggil authorizeSetup
    jobs: [  // Dua baris jobs untuk posisi yang sama
      { id: 'job-1', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' },
      { id: 'job-2-dup', platform_source: 'kalibrr', title: 'Backend Engineer', company: 'Acme Inc.', external_url: 'https://www.kalibrr.com/c/acme/jobs/2' },
    ],
    ai_applications: [  // Lamaran
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-2-dup', status: 'follow_up', submitted_at: '2026-11-18T03:00:00Z', updated_at: '2026-11-22T03:00:00Z' },
    ],
  })
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'already_applied')  // Cek: res.json().code sama dengan 'already_applied'
  assert.match(res.json().error, /^Kamu sudah mengirim lamaran ke Acme pada 18 November 2026\./)
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
})

// Tes: lamaran terkirim ke perusahaan lain tidak memblokir, klaim diambil
test('authorize-submit: lamaran terkirim ke perusahaan lain tidak memblokir, klaim diambil', async () => {
  const { store, authorize } = await authorizeSetup({  // Panggil authorizeSetup
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-old', user_id: USER_ID, job_id: 'job-3', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  const res = await authorize()  // Panggil authorize-submit
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(res.json().authorized, true)  // Cek: res.json().authorized sama dengan true
  assert.equal(store.tables.approval_submit_claims.length, 1)  // Cek: store.tables.approval_submit_claims.length sama dengan 1
})

// Tes: lamaran perusahaan sama yang masih draf, atau milik pengguna lain, tidak memblokir
test('authorize-submit: lamaran perusahaan yang sama tetapi masih draf, atau milik pengguna lain, tidak memblokir', async () => {
  const { authorize } = await authorizeSetup({  // Panggil authorizeSetup
    ai_applications: [
      { id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'draft' },
      { id: 'app-draft', user_id: USER_ID, job_id: 'job-2', status: 'ready', updated_at: '2026-11-20T03:00:00Z' },
      { id: 'app-other', user_id: OTHER_USER_ID, job_id: 'job-2', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' },
    ],
  })
  assert.equal((await authorize()).statusCode, 200)  // Cek: (await authorize()).statusCode sama dengan 200
})

// Tes: baris ai_applications milik persetujuan ini sendiri tidak dihitung ganda
test('authorize-submit: baris ai_applications milik persetujuan ini sendiri tidak dihitung ganda', async () => {
  const { authorize } = await authorizeSetup({  // Panggil authorizeSetup
    ai_applications: [{ id: 'app-1', user_id: USER_ID, job_id: 'job-1', status: 'submitted', submitted_at: '2026-11-20T03:00:00Z', updated_at: '2026-11-20T03:00:00Z' }],
  })
  assert.equal((await authorize()).statusCode, 200)  // Cek: (await authorize()).statusCode sama dengan 200
})

// Tes: galat membaca ai_applications menolak kirim (500 duplicate_check_failed), tanpa klaim
test('authorize-submit: galat membaca ai_applications menolak kirim (500 duplicate_check_failed), tanpa klaim', async () => {
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    {
      approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: FUTURE, company: 'Acme' }],
      jobs: [{ id: 'job-1', platform_source: 'kalibrr', title: 'Backend', company: 'Acme', external_url: 'https://www.kalibrr.com/c/acme/jobs/1' }],
      subscriptions: [{ user_id: USER_ID, ai_model_tier: 'free' }],
    },
    { failTables: { ai_applications: { code: 'XX000', message: 'deadlock detected host=db.internal' } } }  // Tabel ai_applications gagal dengan pesan galat internal
  )
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => NOW.getTime() })  // Aplikasi ekstensi uji
  const token = await issueToken(app)  // Token ekstensi
  const res = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'POST',
    url: '/api/extension/authorize-submit',
    headers: { authorization: `Bearer ${token}` },
    payload: { approvalId: APPROVAL, jobId: 'job-1', pageUrl: PAGE_URL, missingRequiredCount: 0 },
  })
  assert.equal(res.statusCode, 500)  // Cek: res.statusCode sama dengan 500
  assert.equal(res.json().code, 'duplicate_check_failed')  // Cek: res.json().code sama dengan 'duplicate_check_failed'
  assert.ok(!/deadlock|db\.internal/.test(res.body), 'teks galat database tidak boleh sampai ke klien')  // Cek: /deadlock|db\.internal/.test(res.body) bernilai salah (teks galat database tidak boleh sampai ke klien)
  assert.equal(store.tables.approval_submit_claims.length, 0)  // Cek: store.tables.approval_submit_claims.length sama dengan 0
})

// ---- POST /api/approvals/:id/approve ---------------------------------------------------------------------

const A_USER = '11111111-1111-4111-8111-111111111111'  // Konstanta data uji A_USER
const A_JOB = '22222222-2222-4222-8222-222222222222'  // Konstanta data uji A_JOB
const A_JOB_OLD = '22222222-2222-4222-8222-222222222223'  // Konstanta data uji A_JOB_OLD
const A_APP = '33333333-3333-4333-8333-333333333333'  // Konstanta data uji A_APP
const A_APP_OLD = '33333333-3333-4333-8333-333333333334'  // Konstanta data uji A_APP_OLD
const A_APPROVAL = '44444444-4444-4444-8444-444444444444'  // Konstanta data uji A_APPROVAL
const A_FUTURE = new Date(Date.now() + 3_600_000).toISOString()  // Waktu kedaluwarsa di masa depan

// Menyiapkan skenario approve: lamaran lama di perusahaan tertentu
async function approveWith(
  oldCompany: string,
  oldStatus: string,
  opts: { jobPlatform?: string; oldTitle?: string; newTitle?: string; newCompany?: string; sameJobId?: boolean } = {}
) {
  const jobPlatform = opts.jobPlatform ?? 'greenhouse'  // Platform lowongan baru
  const newTitle = opts.newTitle ?? 'Backend Engineer'  // Judul lowongan baru
  const newCompany = opts.newCompany ?? 'GoTo Group'  // Perusahaan lowongan baru
  const oldTitle = opts.oldTitle ?? 'Data Engineer'  // Judul lamaran lama
  const db = new FakeDb({  // Siapkan database palsu di memori
    jobs: [
      { id: A_JOB, title: newTitle, company: newCompany, platform_source: jobPlatform, external_url: 'https://boards.greenhouse.io/goto/jobs/1', description: 'Apply' },
      { id: A_JOB_OLD, title: oldTitle, company: oldCompany, platform_source: 'greenhouse', external_url: 'https://boards.greenhouse.io/x/jobs/2', description: 'Apply' },
    ],
    ai_applications: [
      { id: A_APP, user_id: A_USER, job_id: A_JOB, status: 'ready', cover_letter: 'Surat' },
      { id: A_APP_OLD, user_id: A_USER, job_id: opts.sameJobId ? A_JOB : A_JOB_OLD, status: oldStatus, submitted_at: '2026-11-15T03:00:00Z', updated_at: '2026-11-15T03:00:00Z' },
    ],
    approval_requests: [
      {
        id: A_APPROVAL, user_id: A_USER, job_id: A_JOB, application_id: A_APP, job_title: newTitle,
        company: newCompany, platform: jobPlatform, cover_letter: 'Surat', status: 'pending', expires_at: A_FUTURE,
      },
    ],
  })
  const queued: string[] = []  // Daftar antrean yang tercatat
  const queue = {  // Antrean palsu
    async addApprovedApplyJob() { queued.push('worker'); return { id: 'q-w' } },  // Antre worker
    async addApprovedExtensionApplyJob() { queued.push('extension'); return { id: 'q-e' } },  // Antre ekstensi
  }
  const app = Fastify()  // Aplikasi Fastify
  app.addHook('preHandler', async (req: any) => { req.user = { id: A_USER } })  // Pengganti middleware auth
  await app.register(approvalRoutes, { prefix: '/api/approvals', db: db as any, queue: queue as any, guard: { checkActionRateLimit: async () => {} } })  // Daftarkan route persetujuan
  const res = await app.inject({ method: 'POST', url: `/api/approvals/${A_APPROVAL}/approve`, payload: {} })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  return { res, db, queued }  // Kembalikan respons, database, dan antrean
}

// Tes: posisi sama di perusahaan sama sudah dilamar menghasilkan 409 already_applied; persetujuan tidak disetujui
test('approve (UAT-065): posisi sama di perusahaan sama sudah dilamar = 409 already_applied, persetujuan tetap pending dan tidak diantrekan', async () => {
  const { res, db, queued } = await approveWith('GoToGroup', 'submitted', { oldTitle: 'Backend Engineer' })  // Siapkan skenario
  assert.equal(res.statusCode, 409)  // Cek: res.statusCode sama dengan 409
  assert.equal(res.json().code, 'already_applied')  // Cek: res.json().code sama dengan 'already_applied'
  assert.match(res.json().error, /^Kamu sudah mengirim lamaran ke GoTo Group pada 15 November 2026\. Lamaran tidak dikirim lagi agar tidak dobel\.$/)  // Pesan memuat nama perusahaan dan tanggal
  assert.equal(db.rows('approval_requests')[0].status, 'pending')  // Cek: db.rows('approval_requests')[0].status sama dengan 'pending'
  assert.deepEqual(queued, [])  // Cek: queued berisi sama persis dengan []
})

// Tes: posisi berbeda di perusahaan sama (Team Online, Manatal) tetap disetujui
test('approve (UAT-065 fixture nyata Manatal): posisi berbeda di perusahaan sama (Team Online IT Tester vs Java Developer) disetujui dan masuk antrean', async () => {
  const { res, db, queued } = await approveWith('Team Online', 'submitted', {  // Siapkan skenario dengan data nyata
    jobPlatform: 'manatal',
    oldTitle: 'IT Tester (Yogyakarta) - DM division',
    newTitle: 'Java Developer',
    newCompany: 'Team Online',
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.deepEqual(queued, ['worker'])  // Cek: queued berisi sama persis dengan ['worker']
  assert.equal(db.rows('approval_requests')[0].status, 'approved')  // Cek: db.rows('approval_requests')[0].status sama dengan 'approved'
})

// Tes: perusahaan lain atau lamaran lama masih draf disetujui dan diantrekan seperti biasa
test('approve: perusahaan lain atau lamaran lama masih draf = disetujui dan diantrekan seperti biasa', async () => {
  const other = await approveWith('Amar Bank', 'submitted')  // Perusahaan lain, terkirim
  assert.equal(other.res.statusCode, 200)  // Cek: other.res.statusCode sama dengan 200
  assert.deepEqual(other.queued, ['worker'])  // Cek: other.queued berisi sama persis dengan ['worker']
  assert.equal(other.db.rows('approval_requests')[0].status, 'approved')  // Cek: other.db.rows('approval_requests')[0].status sama dengan 'approved'

  const draft = await approveWith('GoToGroup', 'draft', { oldTitle: 'Backend Engineer' })  // Lamaran lama masih draf
  assert.equal(draft.res.statusCode, 200)  // Cek: draft.res.statusCode sama dengan 200
  assert.deepEqual(draft.queued, ['worker'])  // Cek: draft.queued berisi sama persis dengan ['worker']
})
