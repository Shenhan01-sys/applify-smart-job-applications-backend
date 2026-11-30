import test from 'node:test'
import assert from 'node:assert/strict'
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'
import { MAX_REPEATABLE_ENTRIES, buildRepeatableSections, sanitizeRequestedSections } from '../services/extension-repeatable-sections.js'
import { buildApp, issueToken, makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// -------------------------------------------------------------------------------------------------------------
// Bagian berulang Workable (Education, Experience lewat "+ Add"): backend membalas dengan baris profil apa adanya.
// -------------------------------------------------------------------------------------------------------------

const PAGE_URL = 'https://apply.workable.com/amartha/j/EF9825C989/apply/'

const EDUCATION = [
  { user_id: USER_ID, institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', field_of_study: null, start_year: 2012, end_year: 2015, is_current: false },
  { user_id: USER_ID, institution: 'Universitas Kristen Duta Wacana', degree: 'S1', field_of_study: 'Sistem Informasi', start_year: 2022, end_year: 2026, is_current: true },
]

const WORK = [
  { user_id: USER_ID, company_name: 'PT Lama', role_title: 'Junior Developer', is_current: false, start_date: '2019-03-01', end_date: '2021-02-01', description: 'Membangun layanan internal.' },
  { user_id: USER_ID, company_name: 'PT Baru', role_title: 'Data Analyst', is_current: true, start_date: '2023-06-01', end_date: null, description: 'Analisis penjualan.\nLaporan mingguan.' },
]

async function plan(opts: { work?: any[]; education?: any[]; repeatableSections?: unknown; retryHints?: unknown; controls?: unknown[] } = {}) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }))
  const store = makeExtensionTestDb({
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

test('bagian diminta: baris pendidikan dan pengalaman dikirim, terurut dan apa adanya', async () => {
  const res = await plan({ repeatableSections: ['education', 'experience'] })
  assert.deepEqual(res.repeatableSections?.education, [
    // Yang sedang berjalan lebih dulu; `end_year` perkiraan lulus tidak dikirim sebagai tanggal berakhir.
    { institution: 'Universitas Kristen Duta Wacana', degree: 'S1', fieldOfStudy: 'Sistem Informasi', startDate: '2022', endDate: null },
    { institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', fieldOfStudy: '', startDate: '2012', endDate: '2015' },
  ])
  assert.deepEqual(res.repeatableSections?.experience, [
    { title: 'Data Analyst', company: 'PT Baru', description: 'Analisis penjualan.\nLaporan mingguan.', startDate: '2023-06', endDate: null, current: true },
    { title: 'Junior Developer', company: 'PT Lama', description: 'Membangun layanan internal.', startDate: '2019-03', endDate: '2021-02', current: false },
  ])
})

test('tanpa permintaan: hasil tidak punya repeatableSections (ekstensi lama tidak berubah)', async () => {
  const res = await plan()
  assert.equal('repeatableSections' in res, false)
})

test('hanya bagian yang diminta yang dikirim', async () => {
  const res = await plan({ repeatableSections: ['education'] })
  assert.ok(res.repeatableSections?.education)
  assert.equal(res.repeatableSections?.experience, undefined)
})

test('profil tanpa baris: tidak ada repeatableSections, tidak ada isian karangan', async () => {
  const res = await plan({ work: [], education: [], repeatableSections: ['education', 'experience'] })
  assert.equal('repeatableSections' in res, false)
})

test('putaran kedua (retryHints) tidak membawa baris profil', async () => {
  const res = await plan({
    repeatableSections: ['education', 'experience'],
    controls: [{ controlId: 'cb1', kind: 'select', role: 'combobox', label: 'Country', options: ['Indonesia'], required: true }],
    retryHints: [{ controlId: 'cb1', reasons: ['option_not_found'] }],
  })
  assert.equal('repeatableSections' in res, false)
})

test('nama bagian tak dikenal atau bukan array diabaikan', async () => {
  assert.deepEqual(sanitizeRequestedSections(['experience', 'projects', 'experience', 7, null]), ['experience'])
  assert.deepEqual(sanitizeRequestedSections('education'), [])
  assert.deepEqual(sanitizeRequestedSections(undefined), [])
  const res = await plan({ repeatableSections: 'education' })
  assert.equal('repeatableSections' in res, false)
})

test('paling banyak 3 baris per bagian', () => {
  const work = Array.from({ length: 6 }, (_, i) => ({ role_title: `Role ${i}`, company_name: `PT ${i}`, is_current: false, start_date: `20${10 + i}-01-01`, end_date: `20${10 + i}-12-01` }))
  const education = Array.from({ length: 5 }, (_, i) => ({ institution: `Kampus ${i}`, end_year: 2000 + i }))
  const out = buildRepeatableSections({ requested: ['education', 'experience'], workRows: work, educationRows: education })
  assert.equal(MAX_REPEATABLE_ENTRIES, 3)
  assert.equal(out.education?.length, 3)
  assert.equal(out.experience?.length, 3)
  // Pengalaman: tanggal mulai terbaru lebih dulu.
  assert.deepEqual(out.experience?.map((e) => e.title), ['Role 5', 'Role 4', 'Role 3'])
})

test('baris tanpa kolom wajib dilewati: institusi untuk pendidikan, posisi untuk pengalaman', () => {
  const out = buildRepeatableSections({
    requested: ['education', 'experience'],
    workRows: [{ role_title: '  ', company_name: 'PT Tanpa Posisi' }, { role_title: 'Analyst', company_name: '' }],
    educationRows: [{ institution: '', degree: 'S1' }, { institution: 'Kampus A', degree: 'S1' }],
  })
  assert.deepEqual(out.education?.map((e) => e.institution), ['Kampus A'])
  assert.deepEqual(out.experience?.map((e) => e.title), ['Analyst'])
  assert.equal(out.experience?.[0].company, '')
})

test('masih menjabat hanya dari is_current; tanggal berakhir kosong tidak diklaim masih menjabat', () => {
  const out = buildRepeatableSections({
    requested: ['experience'],
    workRows: [
      { role_title: 'A', is_current: true, start_date: '2024-01-01', end_date: '2024-05-01' },
      { role_title: 'B', is_current: false, start_date: '2022-01-01', end_date: null },
      { role_title: 'C', is_current: false, start_date: null, end_date: null },
    ],
    educationRows: [],
  })
  const byTitle = Object.fromEntries((out.experience ?? []).map((e) => [e.title, e]))
  assert.equal(byTitle.A.current, true)
  assert.equal(byTitle.A.endDate, null, 'masih menjabat: tanggal berakhir tidak dikirim')
  assert.equal(byTitle.B.current, false, 'is_current false tanpa tanggal berakhir: tidak dicentang')
  assert.equal(byTitle.B.endDate, null)
  assert.equal(byTitle.C.current, false, 'tanpa tanggal sama sekali tidak diklaim masih menjabat')

  const finished = buildRepeatableSections({
    requested: ['experience'],
    workRows: [{ role_title: 'D', is_current: false, start_date: '2020-01-01', end_date: '2021-01-01' }],
    educationRows: [],
  })
  assert.deepEqual([finished.experience?.[0].current, finished.experience?.[0].endDate], [false, '2021-01'])
})

test('tahun saja tidak dijadikan bulan; tanggal tidak valid menjadi null; karakter kendali dibuang', () => {
  const out = buildRepeatableSections({
    requested: ['education', 'experience'],
    workRows: [{ role_title: 'Dev\u0007\u0000 Lead', company_name: 'PT  X', start_date: '2020-13-01', end_date: 'bukan tanggal', is_current: false, description: 'a\u0001b' }],
    educationRows: [{ institution: 'Kampus', start_year: 1850, end_year: '2021' }],
  })
  assert.deepEqual(out.education?.[0], { institution: 'Kampus', degree: '', fieldOfStudy: '', startDate: null, endDate: '2021' })
  assert.equal(out.experience?.[0].title, 'Dev Lead')
  assert.equal(out.experience?.[0].startDate, null)
  assert.equal(out.experience?.[0].endDate, null)
  assert.equal(out.experience?.[0].description, 'a b')
})

test('POST /api/extension/plan-form: repeatableSections dari ekstensi sampai ke perencana dan dijawab dengan baris profil', async () => {
  invalidatePlannerContextCache()
  const now = new Date('2026-11-30T05:00:00Z')
  const approvalId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }), () => now.getTime())
  const store = makeExtensionTestDb({
    approval_requests: [{ id: approvalId, user_id: USER_ID, job_id: 'job-1', application_id: 'app-1', status: 'approved', expires_at: '2026-12-01T05:00:00Z' }],
    jobs: [{ id: 'job-1', title: 'Data Scientist', company: 'Amartha', description: '' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso' }],
    work_experiences: WORK,
    education: EDUCATION,
  })
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, planner, now: () => now.getTime() })
  const token = await issueToken(app)
  const send = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/extension/plan-form',
      headers: { authorization: `Bearer ${token}` },
      payload: { approvalId, pageUrl: PAGE_URL, controls: [{ controlId: 'c1', kind: 'text', label: 'First name', required: true }], ...payload },
    })

  const withSections = await send({ repeatableSections: ['education', 'experience'] })
  assert.equal(withSections.statusCode, 200)
  const body = withSections.json()
  assert.equal(body.repeatableSections.education.length, 2)
  assert.equal(body.repeatableSections.experience[0].title, 'Data Analyst')

  const without = await send({})
  assert.equal(without.statusCode, 200)
  assert.equal('repeatableSections' in without.json(), false)
})
