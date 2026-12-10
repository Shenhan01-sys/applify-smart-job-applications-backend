// Tes integrasi untuk token pendidikan di ExtensionPlanner (services/extension-planner.ts) dan latestEducation: data pendidikan pengguna dikirim ke AI sebagai token, bukan teks asli.
// Yang dijamin: universitas, tahun lulus, dan SMA hanya terisi dari baris profil yang ada; tanpa data tidak ada token dan tidak ada aksi pengisian. Model AI dipalsukan dengan fungsi yang mengembalikan JSON tetap.
// Padanan Laravel: feature test dengan mock service AI. Jalankan: npx tsx --test tests/education-tokens.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { ExtensionPlanner, invalidatePlannerContextCache, latestEducation } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, latestEd... dari ../services/extension-planner.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// Audit formulir Lever (Palantir SG New Grad): pertanyaan universitas, tahun lulus, dan SMA tidak punya token profil.
// Data berasal dari tabel `education` (institution, degree, start_year, end_year, is_current). Skema tidak punya kolom bahasa,
// jadi tidak ada token bahasa.

const CONTROLS = [  // Daftar kontrol formulir yang diisi planner
  { controlId: 'uni', kind: 'text', label: 'University', required: true },  // Kontrol uji uni: jenis text, label University
  { controlId: 'grad', kind: 'text', label: 'Expected graduation year', required: true },
  { controlId: 'hs', kind: 'text', label: 'High school', required: false },
  { controlId: 'hsyear', kind: 'text', label: 'High school graduation year', required: false },
]

const AI_ALL = JSON.stringify({  // Jawaban palsu model: semua token pendidikan terisi
  actions: [
    { controlId: 'uni', value: '{{school_name}}' },
    { controlId: 'grad', value: '{{graduation_year}}' },
    { controlId: 'hs', value: '{{high_school_name}}' },
    { controlId: 'hsyear', value: '{{high_school_year}}' },
  ],
})

// Pembantu: jalankan planner untuk satu lowongan dengan baris pendidikan tertentu
async function run(jobId: string, education: any[]) {
  invalidatePlannerContextCache()  // Kosongkan cache konteks planner
  let prompt = ''  // Menyimpan prompt yang dikirim ke AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan pemanggil model palsu
    prompt = JSON.stringify(req)  // Rekam prompt yang dikirim
    return { model: 'm', text: AI_ALL }  // Balas JSON tetap
  })
  const res = await planner.planForm({  // Minta rencana pengisian formulir
    db: makeExtensionTestDb({
      jobs: [{ id: jobId, title: 'New Grad Engineer', company: 'Acme', description: '', location: 'Singapore' }],
      profiles: [{ id: USER_ID, full_name: 'Budi Santoso', skills: [] }],
      education: education.map((e) => ({ user_id: USER_ID, ...e })),
      user_form_answers: [],
    }).db,  // Database uji
    userId: USER_ID,
    jobId,
    pageUrl: 'https://jobs.lever.co/acme/1/apply',
    rawControls: CONTROLS,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a.value]))  // Peta controlId ke nilai yang diisi
  return { byId, prompt }  // Kembalikan hasil dan prompt
}

// Tes: token pendidikan terisi universitas, tahun lulus perkiraan (baris berjalan), SMA, dan tahun lulus SMA
test('token pendidikan: universitas, tahun lulus (perkiraan, baris berjalan), SMA, dan tahun lulus SMA terisi dari tabel education', async () => {
  const { byId, prompt } = await run('job-edu-full', [  // Jalankan dengan dua baris pendidikan
    { institution: 'SMA Negeri 1 Yogyakarta', degree: 'SMA/IPA', start_year: 2018, end_year: 2021, is_current: false },
    { institution: 'Universitas Kristen Duta Wacana', degree: 'S1 Sistem Informasi', start_year: 2022, end_year: 2026, is_current: true },
  ])
  assert.equal(byId.uni, 'Universitas Kristen Duta Wacana')  // Cek: byId.uni sama dengan 'Universitas Kristen Duta Wacana'
  assert.equal(byId.grad, '2026')  // Cek: byId.grad sama dengan '2026'
  assert.equal(byId.hs, 'SMA Negeri 1 Yogyakarta')  // Cek: byId.hs sama dengan 'SMA Negeri 1 Yogyakarta'
  assert.equal(byId.hsyear, '2021')  // Cek: byId.hsyear sama dengan '2021'
  assert.match(prompt, /token \{\{school_name\}\}/)  // Cek: prompt cocok dengan pola /token \{\{school_name\}\}/
  assert.match(prompt, /token \{\{graduation_year\}\}/)  // Cek: prompt cocok dengan pola /token \{\{graduation_year\}\}/
  assert.match(prompt, /token \{\{high_school_name\}\}/)  // Cek: prompt cocok dengan pola /token \{\{high_school_name\}\}/
})

// Tes: tanpa end_year tahun lulus tidak ditebak; tanpa baris SMA token SMA tidak ada
test('token pendidikan: tanpa end_year tahun lulus tidak ditebak, tanpa baris SMA token SMA tidak ada', async () => {
  const { byId, prompt } = await run('job-edu-partial', [  // Jalankan dengan data sebagian
    { institution: 'Universitas Gadjah Mada', degree: 'S1 Ilmu Komputer', start_year: 2022, end_year: null, is_current: true },
  ])
  assert.equal(byId.uni, 'Universitas Gadjah Mada')  // Cek: byId.uni sama dengan 'Universitas Gadjah Mada'
  assert.ok(!('grad' in byId), JSON.stringify(byId))  // Cek: 'grad' in byId bernilai salah
  assert.ok(!('hs' in byId) && !('hsyear' in byId), JSON.stringify(byId))  // Cek: 'hs' in byId) && !('hsyear' in byId bernilai salah
  assert.doesNotMatch(prompt, /\{\{graduation_year\}\}/)  // Cek: prompt tidak cocok dengan pola /\{\{graduation_year\}\}/
  assert.doesNotMatch(prompt, /\{\{high_school_name\}\}/)  // Cek: prompt tidak cocok dengan pola /\{\{high_school_name\}\}/
})

// Tes: tanpa data pendidikan tidak ada token dan tidak ada aksi
test('token pendidikan: tanpa data pendidikan tidak ada token dan tidak ada aksi', async () => {
  const { byId, prompt } = await run('job-edu-none', [])  // Jalankan tanpa pendidikan
  assert.deepEqual(byId, {})  // Cek: byId berisi sama persis dengan {}
  assert.doesNotMatch(prompt, /\{\{school_name\}\}/)  // Cek: prompt tidak cocok dengan pola /\{\{school_name\}\}/
})

// Tes: latestEducation mendahulukan yang berjalan, lalu end_year terbesar; SMA dan kuliah dipisah
test('latestEducation: berjalan lebih dulu, lalu end_year terbesar; SMA dan kuliah dipisah; institusi kosong dilewati', () => {
  const rows = [  // Contoh baris pendidikan
    { institution: 'Kampus Lama', degree: 'D3', start_year: 2015, end_year: 2018, is_current: false },
    { institution: 'Kampus Baru', degree: 'S1', start_year: 2019, end_year: 2023, is_current: false },
    { institution: '', degree: 'S2', start_year: 2024, end_year: 2026, is_current: true },
    { institution: 'SMK Negeri 2', degree: 'SMK', start_year: 2012, end_year: 2015, is_current: false },
    { institution: 'Sunrise High School', degree: 'High School Diploma', start_year: 2010, end_year: 2014, is_current: false },
    { institution: 'Master of Arts Academy', degree: 'MA Linguistics', start_year: 2024, end_year: 2026, is_current: false },
  ]
  assert.equal(latestEducation(rows)?.institution, 'Master of Arts Academy')  // Cek: latestEducation(rows)?.institution sama dengan 'Master of Arts Academy'
  assert.equal(latestEducation(rows, true)?.institution, 'SMK Negeri 2')  // Cek: latestEducation(rows, true)?.institution sama dengan 'SMK Negeri 2'
  assert.equal(latestEducation(rows.filter((r) => r.institution !== 'Master of Arts Academy'))?.institution, 'Kampus Baru')  // Institusi hasil bila baris tertentu dibuang
  assert.equal(latestEducation(null), null)  // Cek: latestEducation(null) sama dengan null
  assert.equal(latestEducation([]), null)  // Cek: latestEducation([]) sama dengan null
  assert.equal(latestEducation([{ institution: 'Kampus Saja', degree: 'S1' }], true), null)  // Cek: latestEducation([{ institution: 'Kampus Saja', degree: 'S1' }], true) sama dengan null
})
