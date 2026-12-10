// Berkas tes ini menguji: services/extension-planner.js, services/extension-repeatable-sections.js. Isinya 11 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan); model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/extension-repeatable-sections.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache dari ../services/extension-planner.js
import { MAX_REPEATABLE_ENTRIES, buildRepeatableSections, sanitizeRequestedSections } from '../services/extension-repeatable-sections.js'  // Impor MAX_REPEATABLE_ENTRIES, buildRepeatableSections, sanitize... dari ../services/extension-repeatable-sections.js
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, issueToken, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// -------------------------------------------------------------------------------------------------------------
// Bagian berulang Workable (Education, Experience lewat "+ Add"): backend membalas dengan baris profil apa adanya.
// -------------------------------------------------------------------------------------------------------------

const PAGE_URL = 'https://apply.workable.com/amartha/j/EF9825C989/apply/'  // Konstanta data uji PAGE_URL

const EDUCATION = [  // Data uji EDUCATION
  { user_id: USER_ID, institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', field_of_study: null, start_year: 2012, end_year: 2015, is_current: false },  // Baris data uji
  { user_id: USER_ID, institution: 'Universitas Kristen Duta Wacana', degree: 'S1', field_of_study: 'Sistem Informasi', start_year: 2022, end_year: 2026, is_current: true },  // Baris data uji
]

const WORK = [  // Data uji WORK
  { user_id: USER_ID, company_name: 'PT Lama', role_title: 'Junior Developer', is_current: false, start_date: '2019-03-01', end_date: '2021-02-01', description: 'Membangun layanan internal.' },  // Baris data uji
  { user_id: USER_ID, company_name: 'PT Baru', role_title: 'Data Analyst', is_current: true, start_date: '2023-06-01', end_date: null, description: 'Analisis penjualan.\nLaporan mingguan.' },  // Baris data uji
]

async function plan(opts: { work?: any[]; education?: any[]; repeatableSections?: unknown; retryHints?: unknown; controls?: unknown[] } = {}) {  // Pembantu tes: fungsi plan
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }))  // Planner dengan pemanggil model AI palsu (stub)
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    jobs: [{ id: 'job-1', title: 'Data Scientist', company: 'Amartha', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', location: 'Jakarta, Indonesia' }],
    work_experiences: opts.work ?? WORK,
    education: opts.education ?? EDUCATION,
  })
  return planner.planForm({
    db: store.db,
    userId: USER_ID,
    jobId: 'job-1',
    pageUrl: PAGE_URL,
    rawControls: opts.controls ?? [{ controlId: 'c1', kind: 'text', label: 'First name', required: true }],
    ...(opts.repeatableSections !== undefined ? { repeatableSections: opts.repeatableSections } : {}),
    ...(opts.retryHints !== undefined ? { retryHints: opts.retryHints } : {}),
  })
}

// Skenario uji: bagian diminta: baris pendidikan dan pengalaman dikirim, terurut dan apa adanya
test('bagian diminta: baris pendidikan dan pengalaman dikirim, terurut dan apa adanya', async () => {
  const res = await plan({ repeatableSections: ['education', 'experience'] })  // Jalankan planner dengan kontrol formulir uji
  assert.deepEqual(res.repeatableSections?.education, [
    // Yang sedang berjalan lebih dulu; `end_year` perkiraan lulus tidak dikirim sebagai tanggal berakhir.
    { institution: 'Universitas Kristen Duta Wacana', degree: 'S1', fieldOfStudy: 'Sistem Informasi', startDate: '2022', endDate: null },
    { institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', fieldOfStudy: '', startDate: '2012', endDate: '2015' },  // Baris pendidikan uji
  ])
  assert.deepEqual(res.repeatableSections?.experience, [
    { title: 'Data Analyst', company: 'PT Baru', description: 'Analisis penjualan.\nLaporan mingguan.', startDate: '2023-06', endDate: null, current: true },  // Baris data uji
    { title: 'Junior Developer', company: 'PT Lama', description: 'Membangun layanan internal.', startDate: '2019-03', endDate: '2021-02', current: false },  // Baris data uji
  ])
})

// Skenario uji: tanpa permintaan: hasil tidak punya repeatableSections (ekstensi lama tidak berubah)
test('tanpa permintaan: hasil tidak punya repeatableSections (ekstensi lama tidak berubah)', async () => {
  const res = await plan()  // Jalankan planner dengan kontrol formulir uji
  assert.equal('repeatableSections' in res, false)  // Cek: 'repeatableSections' in res sama dengan false
})

// Skenario uji: hanya bagian yang diminta yang dikirim
test('hanya bagian yang diminta yang dikirim', async () => {
  const res = await plan({ repeatableSections: ['education'] })  // Jalankan planner dengan kontrol formulir uji
  assert.ok(res.repeatableSections?.education)  // Cek: res.repeatableSections?.education bernilai benar
  assert.equal(res.repeatableSections?.experience, undefined)  // Cek: res.repeatableSections?.experience sama dengan undefined
})

// Skenario uji: profil tanpa baris: tidak ada repeatableSections, tidak ada isian karangan
test('profil tanpa baris: tidak ada repeatableSections, tidak ada isian karangan', async () => {
  const res = await plan({ work: [], education: [], repeatableSections: ['education', 'experience'] })  // Jalankan planner dengan kontrol formulir uji
  assert.equal('repeatableSections' in res, false)  // Cek: 'repeatableSections' in res sama dengan false
})

// Skenario uji: putaran kedua (retryHints) tidak membawa baris profil
test('putaran kedua (retryHints) tidak membawa baris profil', async () => {
  const res = await plan({  // Jalankan planner dengan kontrol formulir uji
    repeatableSections: ['education', 'experience'],
    controls: [{ controlId: 'cb1', kind: 'select', role: 'combobox', label: 'Country', options: ['Indonesia'], required: true }],
    retryHints: [{ controlId: 'cb1', reasons: ['option_not_found'] }],
  })
  assert.equal('repeatableSections' in res, false)  // Cek: 'repeatableSections' in res sama dengan false
})

// Skenario uji: nama bagian tak dikenal atau bukan array diabaikan
test('nama bagian tak dikenal atau bukan array diabaikan', async () => {
  assert.deepEqual(sanitizeRequestedSections(['experience', 'projects', 'experience', 7, null]), ['experience'])
  assert.deepEqual(sanitizeRequestedSections('education'), [])  // Cek: sanitizeRequestedSections('education') berisi sama persis dengan []
  assert.deepEqual(sanitizeRequestedSections(undefined), [])  // Cek: sanitizeRequestedSections(undefined) berisi sama persis dengan []
  const res = await plan({ repeatableSections: 'education' })  // Jalankan planner dengan kontrol formulir uji
  assert.equal('repeatableSections' in res, false)  // Cek: 'repeatableSections' in res sama dengan false
})

// Skenario uji: paling banyak 3 baris per bagian
test('paling banyak 3 baris per bagian', () => {
  const work = Array.from({ length: 6 }, (_, i) => ({ role_title: `Role ${i}`, company_name: `PT ${i}`, is_current: false, start_date: `20${10 + i}-01-01`, end_date: `20${10 + i}-12-01` }))
  const education = Array.from({ length: 5 }, (_, i) => ({ institution: `Kampus ${i}`, end_year: 2000 + i }))
  const out = buildRepeatableSections({ requested: ['education', 'experience'], workRows: work, educationRows: education })  // Panggil buildRepeatableSections
  assert.equal(MAX_REPEATABLE_ENTRIES, 3)  // Cek: MAX_REPEATABLE_ENTRIES sama dengan 3
  assert.equal(out.education?.length, 3)  // Cek: out.education?.length sama dengan 3
  assert.equal(out.experience?.length, 3)  // Cek: out.experience?.length sama dengan 3
  // Pengalaman: tanggal mulai terbaru lebih dulu.
  assert.deepEqual(out.experience?.map((e) => e.title), ['Role 5', 'Role 4', 'Role 3'])
})

// Skenario uji: baris tanpa kolom wajib dilewati: institusi untuk pendidikan, posisi untuk pengalaman
test('baris tanpa kolom wajib dilewati: institusi untuk pendidikan, posisi untuk pengalaman', () => {
  const out = buildRepeatableSections({  // Panggil buildRepeatableSections
    requested: ['education', 'experience'],
    workRows: [{ role_title: '  ', company_name: 'PT Tanpa Posisi' }, { role_title: 'Analyst', company_name: '' }],
    educationRows: [{ institution: '', degree: 'S1' }, { institution: 'Kampus A', degree: 'S1' }],
  })
  assert.deepEqual(out.education?.map((e) => e.institution), ['Kampus A'])  // Cek: out.education?.map((e) => e.institution) berisi sama persis dengan ['Kampus A']
  assert.deepEqual(out.experience?.map((e) => e.title), ['Analyst'])  // Cek: out.experience?.map((e) => e.title) berisi sama persis dengan ['Analyst']
  assert.equal(out.experience?.[0].company, '')  // Cek: out.experience?.[0].company sama dengan ''
})

// Skenario uji: masih menjabat hanya dari is_current; tanggal berakhir kosong tidak diklaim masih menjabat
test('masih menjabat hanya dari is_current; tanggal berakhir kosong tidak diklaim masih menjabat', () => {
  const out = buildRepeatableSections({  // Panggil buildRepeatableSections
    requested: ['experience'],
    workRows: [
      { role_title: 'A', is_current: true, start_date: '2024-01-01', end_date: '2024-05-01' },  // Baris data uji
      { role_title: 'B', is_current: false, start_date: '2022-01-01', end_date: null },  // Baris data uji
      { role_title: 'C', is_current: false, start_date: null, end_date: null },
    ],
    educationRows: [],
  })
  const byTitle = Object.fromEntries((out.experience ?? []).map((e) => [e.title, e]))
  assert.equal(byTitle.A.current, true)  // Cek: byTitle.A.current sama dengan true
  assert.equal(byTitle.A.endDate, null, 'masih menjabat: tanggal berakhir tidak dikirim')  // Cek: byTitle.A.endDate sama dengan null (masih menjabat: tanggal berakhir tidak dikirim)
  assert.equal(byTitle.B.current, false, 'is_current false tanpa tanggal berakhir: tidak dicentang')  // Cek: byTitle.B.current sama dengan false (is_current false tanpa tanggal berakhir: tidak dicentang)
  assert.equal(byTitle.B.endDate, null)  // Cek: byTitle.B.endDate sama dengan null
  assert.equal(byTitle.C.current, false, 'tanpa tanggal sama sekali tidak diklaim masih menjabat')  // Cek: byTitle.C.current sama dengan false (tanpa tanggal sama sekali tidak diklaim masih menjabat)

  const finished = buildRepeatableSections({  // Panggil buildRepeatableSections
    requested: ['experience'],
    workRows: [{ role_title: 'D', is_current: false, start_date: '2020-01-01', end_date: '2021-01-01' }],
    educationRows: [],
  })
  assert.deepEqual([finished.experience?.[0].current, finished.experience?.[0].endDate], [false, '2021-01'])
})

// Skenario uji: tahun saja tidak dijadikan bulan; tanggal tidak valid menjadi null; karakter kendali dibuang
test('tahun saja tidak dijadikan bulan; tanggal tidak valid menjadi null; karakter kendali dibuang', () => {
  const out = buildRepeatableSections({  // Panggil buildRepeatableSections
    requested: ['education', 'experience'],
    workRows: [{ role_title: 'Dev\u0007\u0000 Lead', company_name: 'PT  X', start_date: '2020-13-01', end_date: 'bukan tanggal', is_current: false, description: 'a\u0001b' }],
    educationRows: [{ institution: 'Kampus', start_year: 1850, end_year: '2021' }],
  })
  assert.deepEqual(out.education?.[0], { institution: 'Kampus', degree: '', fieldOfStudy: '', startDate: null, endDate: '2021' })
  assert.equal(out.experience?.[0].title, 'Dev Lead')  // Cek: out.experience?.[0].title sama dengan 'Dev Lead'
  assert.equal(out.experience?.[0].startDate, null)  // Cek: out.experience?.[0].startDate sama dengan null
  assert.equal(out.experience?.[0].endDate, null)  // Cek: out.experience?.[0].endDate sama dengan null
  assert.equal(out.experience?.[0].description, 'a b')  // Cek: out.experience?.[0].description sama dengan 'a b'
})

// Skenario uji: POST /api/extension/plan-form: repeatableSections dari ekstensi sampai ke perencana dan dijawab dengan baris profil
test('POST /api/extension/plan-form: repeatableSections dari ekstensi sampai ke perencana dan dijawab dengan baris profil', async () => {
  invalidatePlannerContextCache()
  const now = new Date('2026-11-30T05:00:00Z')  // Buat objek Date
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => now.getTime())  // Planner dengan pemanggil model AI palsu (stub)
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-12-01T05:00:00Z' }],
    jobs: [{ id: 'job-1', title: 'Data Scientist', company: 'Amartha', description: '' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],
    work_experiences: WORK,
    education: EDUCATION,
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })  // Aplikasi ekstensi uji dengan database palsu
  const token = await issueToken(app)  // Token ekstensi uji
  const send = (payload: Record<string, unknown>) =>  // Pembantu tes: fungsi send
    app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId, pageUrl: PAGE_URL, controls: [{ controlId: 'c1', kind: 'text', label: 'First name', required: true }], ...payload },
    })

  const withSections = await send({ repeatableSections: ['education', 'experience'] })  // Panggil send
  assert.equal(withSections.statusCode, 200)  // Cek: withSections.statusCode sama dengan 200
  const body = withSections.json()  // Panggil withSections.json
  assert.equal(body.repeatableSections.education.length, 2)  // Cek: body.repeatableSections.education.length sama dengan 2
  assert.equal(body.repeatableSections.experience[0].title, 'Data Analyst')  // Cek: body.repeatableSections.experience[0].title sama dengan 'Data Analyst'

  const without = await send({})  // Panggil send
  assert.equal(without.statusCode, 200)  // Cek: without.statusCode sama dengan 200
  assert.equal('repeatableSections' in without.json(), false)  // Cek: 'repeatableSections' in without.json() sama dengan false
})
