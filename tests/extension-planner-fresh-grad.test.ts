// Tes integrasi untuk ExtensionPlanner pada formulir riwayat kerja (services/extension-planner.ts: NO_WORK_EXPERIENCE_RE, monthYear, latestWorkExperience): pelamar fresh graduate tidak dikarang riwayat kerjanya.
// Aturan: tanpa riwayat kerja sakelar saya belum punya pengalaman dicentang lebih dulu dan posisi serta perusahaan tidak diisi; dengan riwayat kerja sakelar tidak dicentang walau model memintanya; riwayat terakhir menjadi token dan bulan mulai dicocokkan ke pilihan Agu dan sejenisnya. Model dipalsukan. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, NO_WORK_EXPERIENCE_RE, invalidatePlannerContextCache, latestWorkExperience, monthYear, noWorkExperienceState } from '../services/extension-planner.js'  // Impor ExtensionPlanner, NO_WORK_EXPERIENCE_RE, invalidatePlanne... dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Uji live JobStreet 26 November 2026: langkah profil meminta "Posisi pekerjaan" dan "Nama perusahaan", dengan sakelar
// "Saya baru masuk dunia kerja" untuk pelamar tanpa riwayat kerja.

const CONTROLS = [  // Daftar kontrol riwayat kerja uji
  { controlId: 'fresh', kind: 'checkbox', label: 'Saya baru masuk dunia kerja', required: false },  // Kontrol uji fresh: jenis checkbox, label Saya baru masuk dunia kerja
  { controlId: 'title', kind: 'select', label: 'Posisi pekerjaan', required: true },  // Kontrol uji title: jenis select, label Posisi pekerjaan
  { controlId: 'company', kind: 'text', label: 'Nama perusahaan', required: true },  // Kontrol uji company: jenis text, label Nama perusahaan
  { controlId: 'city', kind: 'text', label: 'Kota domisili', required: true },  // Kontrol uji city: jenis text, label Kota domisili
]

function seed(jobId: string, opts: { work?: any[]; years?: number | null } = {}) {  // Pembuat data awal dengan atau tanpa riwayat kerja
  return {
    jobs: [{ id: jobId, title: 'QA Tester Intern', company: 'Acme', description: '', location: 'Jakarta' }],
    profiles: [{ id: USER_ID, full_name: 'Budi Santoso', skills: [], experience_years: opts.years ?? null }],
    work_experiences: (opts.work ?? []).map((w) => ({ user_id: USER_ID, ...w })),
    user_form_answers: [],
  }
}

async function plan(jobId: string, opts: { work?: any[]; years?: number | null }, aiText = '{"actions":[]}') {  // Pembantu: jalankan planner dan catat kontrol yang dikirim ke AI
  invalidatePlannerContextCache()
  let aiControls: string[] = []  // Kontrol yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    aiControls = String(req.user ?? req.prompt ?? JSON.stringify(req)).match(/"controlId":"[^"]+"/g) ?? []
    return { model: 'm', text: aiText }
  })
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb(seed(jobId, opts)).db,
    userId: USER_ID,
    jobId,
    pageUrl: 'https://id.jobstreet.com/id/job/1/apply/profile',
    rawControls: CONTROLS,
  })
  return { res, aiControls }
}

// Tes: tanpa riwayat kerja sakelar dicentang lebih dulu; posisi dan perusahaan tidak diisi
test('tanpa riwayat kerja: sakelar dicentang lebih dulu, posisi dan perusahaan tidak diisi atau ditanyakan', async () => {
  const { res } = await plan('job-fresh', {}, '{"actions":[{"controlId":"title","value":"QA Tester"}]}')  // Jalankan
  assert.deepEqual(res.actions[0], { controlId: 'fresh', kind: 'checkbox', value: true, source: 'fact' })
  const ids = res.actions.map((a: any) => a.controlId)  // Daftar controlId aksi
  assert.ok(!ids.includes('title') && !ids.includes('company'), JSON.stringify(res.actions))  // Cek: ids.includes('title') && !ids.includes('company') bernilai salah
  const asked = res.pendingQuestions.map((q: any) => q.label)  // Daftar label pertanyaan
  assert.ok(!asked.includes('Posisi pekerjaan') && !asked.includes('Nama perusahaan'), JSON.stringify(asked))  // Cek: asked.includes('Posisi pekerjaan') && !asked.includes('Nama perusahaan') bernilai salah
  assert.ok(asked.includes('Kota domisili') || ids.includes('city'), 'kolom lain tetap diproses')  // Cek: asked.includes('Kota domisili') || ids.includes('city') bernilai benar (kolom lain tetap diproses)
})

// Tes: dengan riwayat kerja sakelar tidak dicentang walau AI memintanya
test('dengan riwayat kerja: sakelar tidak dicentang walau AI memintanya', async () => {
  const { res } = await plan(  // Jalankan
    'job-exp',
    { work: [{ company_name: 'PT Contoh', is_current: true, start_date: '2024-01-01', end_date: null }] },  // Baris data uji
    '{"actions":[{"controlId":"fresh","value":true}]}',
  )
  assert.ok(!res.actions.some((a: any) => a.controlId === 'fresh'), JSON.stringify(res.actions))  // Cek: res.actions.some((a: any) => a.controlId === 'fresh') bernilai salah
})

// Tes: experience_years positif dihitung punya pengalaman; galat kueri riwayat kerja dihitung punya
test('experience_years positif dihitung punya pengalaman; galat kueri riwayat kerja dihitung tidak diketahui', () => {
  assert.equal(noWorkExperienceState([], { experience_years: 2 }), 'has')  // Cek: noWorkExperienceState([], { experience_years: 2 }) sama dengan 'has'
  assert.equal(noWorkExperienceState([], { experience_years: 0 }), 'none')  // Cek: noWorkExperienceState([], { experience_years: 0 }) sama dengan 'none'
  assert.equal(noWorkExperienceState(null, {}), 'unknown')  // Cek: noWorkExperienceState(null, {}) sama dengan 'unknown'
  assert.equal(noWorkExperienceState([{ company_name: 'X' }], {}), 'has')  // Cek: noWorkExperienceState([{ company_name: 'X' }], {}) sama dengan 'has'
})

// Tes: sakelar yang sudah menyala tidak diklik ulang
test('sakelar yang sudah menyala tidak diklik ulang', async () => {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: '{"actions":[]}' }))  // Planner dengan model palsu
  const res = await planner.planForm({  // Minta rencana
    db: makeExtensionTestDb(seed('job-on')).db,
    userId: USER_ID,
    jobId: 'job-on',
    pageUrl: 'https://id.jobstreet.com/id/job/1/apply/profile',
    rawControls: [{ ...CONTROLS[0], checked: true }, CONTROLS[3]],
  })
  assert.ok(!res.actions.some((a: any) => a.controlId === 'fresh'))  // Cek: res.actions.some((a: any) => a.controlId === 'fresh') bernilai salah
})

// Tes: NO_WORK_EXPERIENCE_RE mengenali label sakelar, label biasa tidak
test('NO_WORK_EXPERIENCE_RE: label sakelar dikenali, label biasa tidak', () => {
  for (const l of ['Saya baru masuk dunia kerja', 'Saya belum punya pengalaman kerja', "I don't have work experience", 'I have no work experience', 'Fresh graduate']) {  // Untuk tiap label sakelar
    assert.match(l, NO_WORK_EXPERIENCE_RE, l)  // Cek: l cocok dengan pola NO_WORK_EXPERIENCE_RE
  }
  for (const l of ['Pengalaman kerja (tahun)', 'Posisi pekerjaan', 'Saya setuju dengan syarat']) assert.doesNotMatch(l, NO_WORK_EXPERIENCE_RE, l)  // Ulangi untuk setiap data: cek: l tidak cocok dengan pola NO_WORK_EXPERIENCE_RE
})

// Tes: riwayat karir; peran terakhir menjadi token, bulan mulai cocok dengan pilihan Agu
test('riwayat karir: peran terakhir jadi token, bulan mulai cocok dengan pilihan "Agu", dan masuk prompt', async () => {
  invalidatePlannerContextCache()
  let prompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    prompt = JSON.stringify(req)
    return {
      model: 'm',
      text: JSON.stringify({
        actions: [
          { controlId: 'company', value: '{{latest_company}}' },  // Balasan model: isi company dengan '{{latest_company}}'
          { controlId: 'smonth', value: '{{latest_start_month}}' },  // Balasan model: isi smonth dengan '{{latest_start_month}}'
          { controlId: 'syear', value: '{{latest_start_year}}' },  // Balasan model: isi syear dengan '{{latest_start_year}}'
          { controlId: 'still', value: true },  // Balasan model: isi still dengan true
        ],
      }),
    }
  })
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des']  // Daftar bulan pada dropdown
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb(
      seed('job-career', {
        work: [
          { company_name: 'PT Lama', role_title: 'Intern', is_current: false, start_date: '2022-01-01', end_date: '2022-06-30' },  // Baris data uji
          { company_name: 'Kebaya Oma', role_title: 'Freelancer', is_current: true, start_date: '2024-08-01', end_date: null },  // Baris data uji
        ],
      }),
    ).db,
    userId: USER_ID,
    jobId: 'job-career',
    pageUrl: 'https://id.jobstreet.com/id/job/1/apply/profile',
    rawControls: [
      { controlId: 'company', kind: 'text', label: 'Nama perusahaan', required: true },  // Kontrol uji company: jenis text, label Nama perusahaan
      { controlId: 'smonth', kind: 'select', label: 'Mulai', options: months, required: false },  // Kontrol uji smonth: jenis select, label Mulai
      { controlId: 'syear', kind: 'select', label: 'Mulai tahun', options: ['2026', '2025', '2024', '2023'], required: false },  // Kontrol uji syear: jenis select, label Mulai tahun
      { controlId: 'still', kind: 'checkbox', label: 'Masih dalam jabatan ini', required: false },  // Kontrol uji still: jenis checkbox, label Masih dalam jabatan ini
    ],
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a.value]))  // Peta controlId ke nilai
  assert.equal(byId.company, 'Kebaya Oma')  // Cek: byId.company sama dengan 'Kebaya Oma'
  assert.equal(byId.smonth, 'Agu')  // Cek: byId.smonth sama dengan 'Agu'
  assert.equal(byId.syear, '2024')  // Cek: byId.syear sama dengan '2024'
  assert.equal(byId.still, true)  // Cek: byId.still sama dengan true
  assert.match(prompt, /latest_company/)  // Cek: prompt cocok dengan pola /latest_company/
  assert.match(prompt, /Masih menjabat di peran ini: ya/)  // Cek: prompt cocok dengan pola /Masih menjabat di peran ini: ya/
})

// Tes: monthYear dan latestWorkExperience
test('monthYear dan latestWorkExperience', () => {
  assert.deepEqual(monthYear('2024-08-01'), { month: 'Agustus', year: '2024' })  // Cek: monthYear('2024-08-01') berisi sama persis dengan { month: 'Agustus', year: '2024' }
  assert.equal(monthYear('bukan tanggal'), null)  // Cek: monthYear('bukan tanggal') sama dengan null
  assert.equal(monthYear(null), null)  // Cek: monthYear(null) sama dengan null
  const rows = [  // Daftar baris kerja
    { role_title: 'A', start_date: '2023-01-01', is_current: false },  // Baris data uji
    { role_title: 'B', start_date: '2020-01-01', is_current: true },
    { role_title: '', company_name: '', start_date: '2025-01-01', is_current: true },
  ]
  assert.equal(latestWorkExperience(rows)?.role_title, 'B')  // Cek: latestWorkExperience(rows)?.role_title sama dengan 'B'
  assert.equal(latestWorkExperience(null), null)  // Cek: latestWorkExperience(null) sama dengan null
})

// Tes: judul kelompok (legend Mulai atau Berakhir) ikut di label pertanyaan Bulan dan Tahun
test('judul kelompok (legend Mulai/Berakhir) ikut di label pertanyaan Bulan dan Tahun', async () => {
  invalidatePlannerContextCache()
  let prompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    prompt = JSON.stringify(req)
    return { model: 'm', text: '{"actions":[]}' }
  })
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des']  // Daftar bulan
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb(seed('job-group')).db,
    userId: USER_ID,
    jobId: 'job-group',
    pageUrl: 'https://id.jobstreet.com/id/job/1/apply/profile',
    rawControls: [
      { controlId: 'sm', kind: 'select', label: 'Bulan', groupLabel: 'Mulai', options: months, required: true },  // Kontrol uji sm: jenis select, label Bulan
      { controlId: 'em', kind: 'select', label: 'Bulan', groupLabel: 'Berakhir', options: months, required: true },  // Kontrol uji em: jenis select, label Bulan
    ],
  })
  assert.match(prompt, /Mulai Bulan/)  // Cek: prompt cocok dengan pola /Mulai Bulan/
  assert.match(prompt, /Berakhir Bulan/)  // Cek: prompt cocok dengan pola /Berakhir Bulan/
  const labels = res.pendingQuestions.map((q: any) => q.label)  // Daftar label pertanyaan
  assert.ok(labels.includes('Mulai Bulan') && labels.includes('Berakhir Bulan'), JSON.stringify(labels))  // Cek: labels.includes('Mulai Bulan') && labels.includes('Berakhir Bulan') bernilai benar
})
