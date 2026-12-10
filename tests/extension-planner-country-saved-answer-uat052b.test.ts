// Tes integrasi untuk ExtensionPlanner pada kolom Location dengan jawaban tersimpan (user_form_answers): negara diambil dari pengaturan atau profil, atau dari jawaban tersimpan yang persis nama negara, dan jawaban tersimpan berupa kota tidak dipakai untuk kolom negara.
// Data kontrol dan baris jawaban tersimpan dari fixture JSON bentuk nyata (tidak diubah). Model AI dipalsukan dengan fungsi yang membalas JSON tetap. Padanan Laravel: feature test dengan fixture. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache dari ../services/extension-planner.js
import { isCountryNameOnly, residenceCountryOverride } from '../services/country-question.js'  // Impor isCountryNameOnly, residenceCountryOverride dari ../services/country-question.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS UAT-052: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-country-saved-answer-uat052b.test.ts) | E2E BELUM
//
// UAT-052b (Ashby ElevenLabs "GTM Enablement - Onboarding & Operations", 3 Des 2026): UAT-052 membuat pencocokan fakta menjawab negara
// untuk kolom Location bertipe Country, tetapi langkah 1 perencana (jawaban tersimpan menang) berjalan lebih dulu dan mengisi
// "Yogyakarta, Indonesia" dari baris `user_form_answers` kunci "location" (disimpan 29 Nov). Portal menjawab "No results" dan kolom wajib
// itu kosong. Negara dari pengaturan harus menang atas jawaban tersimpan berupa kota; jawaban tersimpan yang persis nama negara tetap dipakai.
// Kontrol dan baris tersimpan di fixture adalah bentuk asli dari hari itu (uat052-ashby-elevenlabs-location.json, uat052b-saved-location-answers.json).

const CONTROL_FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052-ashby-elevenlabs-location.json', import.meta.url), 'utf8'))  // Baca fixture kontrol Location portal Ashby
const SAVED_FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052b-saved-location-answers.json', import.meta.url), 'utf8'))  // Baca fixture jawaban tersimpan
const PAGE = 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application'  // Konstanta data uji PAGE
const locationControl = (extra: Record<string, unknown> = {}) => ({ ...CONTROL_FIXTURE.location, ...extra })  // Pembuat kontrol Location dengan penimpa

interface PlanOpts {  // Opsi untuk pembantu plan
  settings?: Record<string, unknown>
  answers?: Array<Record<string, unknown>>
  profileLocation?: string
  ai?: Array<{ controlId: string; value: string }>
  retryHints?: unknown
}

// Pembantu: jalankan planner dengan kontrol dan jawaban tersimpan
async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }))  // Planner dengan model palsu
  const res = await planner.planForm({  // Minta rencana pengisian
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-eleven', title: 'GTM Enablement - Onboarding & Operations', company: 'ElevenLabs', description: '', location: 'London' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: opts.profileLocation ?? CONTROL_FIXTURE.user.profile_location }],
      user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', ...(opts.settings ?? SAVED_FIXTURE.settings) }],
      user_form_answers: (opts.answers ?? SAVED_FIXTURE.savedAnswers).map((a: Record<string, unknown>) => ({ user_id: USER_ID, ...a })),
    }).db,
    userId: USER_ID,
    jobId: 'job-eleven',
    pageUrl: PAGE,
    rawControls,
    retryHints: opts.retryHints,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // Peta controlId ke aksi
  return { res, byId, asked: res.pendingQuestions.map((q: any) => q.label) }
}

const savedRow = (label: string, answer: string) => ({  // Pembuat baris jawaban tersimpan
  question_key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
  question_label: label,
  answer,
})

// Tes: Location Ashby asli dan baris tersimpan asli diisi negara, tidak diisi kota
test('UAT-052b: Location Ashby asli + baris tersimpan asli "Yogyakarta, Indonesia": diisi negara dari pengaturan, bukan kota', async () => {
  const { res, byId, asked } = await plan([locationControl()])  // Jalankan
  const a = byId.applify_c_3  // Aksi untuk kontrol itu
  assert.ok(a, `Location harus terisi: ${JSON.stringify(res)}`)  // Cek: a bernilai benar
  assert.equal(a.value, 'Indonesia')  // Cek: a.value sama dengan 'Indonesia'
  assert.equal(a.source, 'fact')  // Cek: a.source sama dengan 'fact'
  assert.equal(a.typeToSearch, true)  // Cek: a.typeToSearch sama dengan true
  assert.ok(!res.actions.some((x: any) => String(x.value).includes('Yogyakarta')), JSON.stringify(res.actions))  // Cek: res.actions.some((x: any) => String(x.value).includes('Yogyakarta')) bernilai salah
  assert.ok(!asked.includes('Location'), JSON.stringify(asked))  // Cek: asked.includes('Location') bernilai salah
})

// Tes: negara dari lokasi Profil dipakai bila kolom country di pengaturan kosong
test('UAT-052b: negara dari lokasi Profil dipakai bila kolom country di pengaturan kosong', async () => {
  const { byId } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Yogyakarta, Indonesia' })  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
  assert.equal(byId.applify_c_3?.source, 'fact')  // Cek: byId.applify_c_3?.source sama dengan 'fact'
})

// Tes: tanpa negara di pengaturan dan profil, jawaban tersimpan dipakai bila persis nama negara
test('UAT-052b: tanpa negara di pengaturan dan profil, jawaban tersimpan dipakai seperti sebelumnya', async () => {
  const { byId } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Remote' })  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta, Indonesia'
  assert.equal(byId.applify_c_3?.source, 'saved')  // Cek: byId.applify_c_3?.source sama dengan 'saved'
})

// Tes: jawaban tersimpan yang persis nama negara tetap dipakai
test('UAT-052b: jawaban tersimpan yang persis nama negara tetap dipakai (sebagai jawaban tersimpan)', async () => {
  for (const answer of ['Indonesia', 'Malaysia', 'Singapore']) {  // Untuk tiga nama negara
    const { byId } = await plan([locationControl()], { answers: [savedRow('Location', answer)] })  // Jalankan
    assert.equal(byId.applify_c_3?.value, answer, answer)  // Cek: byId.applify_c_3?.value sama dengan answer
    assert.equal(byId.applify_c_3?.source, 'saved', answer)  // Cek: byId.applify_c_3?.source sama dengan 'saved'
  }
})

// Tes: jawaban tersimpan berupa kota, kota dan negara, teks lain, atau kode telepon tidak dipakai
test('UAT-052b: jawaban tersimpan berupa kota, "kota, negara", teks lain, atau kode telepon kalah dari negara pengaturan', async () => {
  for (const answer of ['Yogyakarta', 'Yogyakarta, Indonesia', 'Jakarta Selatan', 'Daerah Istimewa Yogyakarta', 'Remote', 'Indonesia +62']) {  // Untuk tiap jawaban tidak sah
    const { byId } = await plan([locationControl()], { answers: [savedRow('Location', answer)] })  // Jalankan
    assert.equal(byId.applify_c_3?.value, 'Indonesia', answer)  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
    assert.equal(byId.applify_c_3?.source, 'fact', answer)  // Cek: byId.applify_c_3?.source sama dengan 'fact'
  }
})

// Tes: kolom Location tanpa pertanyaan negara tetap memakai jawaban tersimpan kota
test('UAT-052b: kolom Location tanpa pertanyaan negara tetap memakai jawaban tersimpan kota (UAT-052 tidak berubah)', async () => {
  const { byId } = await plan([locationControl({ helperText: undefined })])  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta, Indonesia'
  assert.equal(byId.applify_c_3?.source, 'saved')  // Cek: byId.applify_c_3?.source sama dengan 'saved'
  for (const helperText of ['Which city do you live in?', 'City, Country', 'Kota tempat tinggal Anda']) {  // Untuk tiap helperText kota
    const r = await plan([locationControl({ helperText })])  // Jalankan
    assert.equal(r.byId.applify_c_3?.value, 'Yogyakarta, Indonesia', helperText)  // Cek: r.byId.applify_c_3?.value sama dengan 'Yogyakarta, Indonesia'
    assert.equal(r.byId.applify_c_3?.source, 'saved', helperText)  // Cek: r.byId.applify_c_3?.source sama dengan 'saved'
  }
})

// Tes: kolom negara bukan tempat tinggal (kode negara, asal, kewarganegaraan) tidak diisi negara tempat tinggal
test('UAT-052b: kolom negara bukan tempat tinggal (kode negara, asal, kewarganegaraan) tidak tersentuh', async () => {
  for (const helperText of ['Country code', 'Country of birth', 'Country of origin', 'Country of citizenship']) {  // Untuk tiap helperText
    const { byId } = await plan([locationControl({ helperText })])  // Jalankan
    assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia', helperText)  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta, Indonesia'
    assert.equal(byId.applify_c_3?.source, 'saved', helperText)  // Cek: byId.applify_c_3?.source sama dengan 'saved'
  }
})

// Tes: dropdown Location dengan daftar negara memilih Indonesia dari daftar
test('UAT-052b: dropdown Location dengan daftar negara memilih Indonesia dari daftar, bukan kota tersimpan', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Indonesia', 'Singapore'] })])  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
  assert.equal(byId.applify_c_3?.source, 'fact')  // Cek: byId.applify_c_3?.source sama dengan 'fact'
  assert.equal(byId.applify_c_3?.typeToSearch, undefined)  // Cek: byId.applify_c_3?.typeToSearch sama dengan undefined
})

// Tes: dropdown tanpa pilihan Indonesia dan tanpa Others memakai jawaban tersimpan
test('UAT-052b: dropdown tanpa pilihan Indonesia dan tanpa Others: jawaban tersimpan lama tidak memaksa isian salah', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Singapore'] })])  // Jalankan
  assert.equal(byId.applify_c_3?.value, undefined, JSON.stringify(byId))  // Cek: byId.applify_c_3?.value sama dengan undefined
})

// Langkah 1 dan 2 dilewati pada putaran kedua (retryHints, mis. setelah `option_not_found` untuk "Yogyakarta, Indonesia"), jadi satu-satunya
// jalur ke jawaban tersimpan adalah token {{saved_answer_N}} yang dipilih model.
const RETRY = [{ controlId: 'applify_c_3', reasons: ['option_not_found'] }]
const OTHER_KEY = { question_key: 'where are you based out of', question_label: 'Where are you based out of?' }  // Baris jawaban tersimpan lain

// Tes: putaran kedua; token jawaban tersimpan yang berisi kota tidak dipakai untuk kolom negara
test('UAT-052b: putaran kedua: model yang memilih token {{saved_answer_N}} berisi kota untuk kolom negara tertimpa negara pengaturan', async () => {
  const { byId } = await plan([locationControl()], {  // Jalankan
    answers: [{ ...OTHER_KEY, answer: 'Yogyakarta, Indonesia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
  assert.equal(byId.applify_c_3?.source, 'fact')  // Cek: byId.applify_c_3?.source sama dengan 'fact'
  assert.equal(byId.applify_c_3?.typeToSearch, true)  // Cek: byId.applify_c_3?.typeToSearch sama dengan true
})

// Tes: putaran kedua; token berisi nama negara saja dipakai apa adanya
test('UAT-052b: putaran kedua: token berisi nama negara saja dipakai apa adanya (jalur jawaban tersimpan lama)', async () => {
  const { byId } = await plan([locationControl()], {  // Jalankan
    answers: [{ ...OTHER_KEY, answer: 'Malaysia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Malaysia')  // Cek: byId.applify_c_3?.value sama dengan 'Malaysia'
})

// Tes: putaran kedua tanpa negara di pengaturan dan profil
test('UAT-052b: putaran kedua tanpa negara di pengaturan dan profil: token berisi kota dipakai seperti sebelumnya', async () => {
  const { byId } = await plan([locationControl()], {  // Jalankan
    settings: { current_city: 'Yogyakarta', country: '' },
    profileLocation: 'Remote',
    answers: [{ ...OTHER_KEY, answer: 'Yogyakarta, Indonesia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta, Indonesia'
})

// Tes: isCountryNameOnly dan residenceCountryOverride dipanggil langsung
test('UAT-052b: isCountryNameOnly dan residenceCountryOverride langsung', () => {
  for (const t of ['Indonesia', 'indonesia', 'Malaysia', 'Singapore', 'United States']) assert.equal(isCountryNameOnly(t), true, t)  // Ulangi untuk setiap data: cek: isCountryNameOnly(t) sama dengan true
  for (const t of ['Yogyakarta', 'Yogyakarta, Indonesia', 'Jakarta', 'Remote', 'Indonesia +62', '', '   ', null, undefined, 42]) assert.equal(isCountryNameOnly(t), false, String(t))  // Ulangi untuk setiap data: cek: isCountryNameOnly(t) sama dengan false
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', 'Indonesia'), 'Indonesia')  // Cek: residenceCountryOverride('Yogyakarta, Indonesia', 'Indonesia') sama dengan 'Indonesia'
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', '  Indonesia '), 'Indonesia')  // Cek: residenceCountryOverride('Yogyakarta, Indonesia', ' Indonesia ') sama dengan 'Indonesia'
  assert.equal(residenceCountryOverride('Malaysia', 'Indonesia'), null)  // Cek: residenceCountryOverride('Malaysia', 'Indonesia') sama dengan null
  assert.equal(residenceCountryOverride('Indonesia', 'Indonesia'), null)  // Cek: residenceCountryOverride('Indonesia', 'Indonesia') sama dengan null
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', ''), null)  // Cek: residenceCountryOverride('Yogyakarta, Indonesia', '') sama dengan null
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', undefined), null)  // Cek: residenceCountryOverride('Yogyakarta, Indonesia', undefined) sama dengan null
})
