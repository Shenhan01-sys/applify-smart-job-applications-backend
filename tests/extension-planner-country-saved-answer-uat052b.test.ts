import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ExtensionPlanner, invalidatePlannerContextCache } from '../services/extension-planner.js'
import { isCountryNameOnly, residenceCountryOverride } from '../services/country-question.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// STATUS UAT-052: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/extension-planner-country-saved-answer-uat052b.test.ts) | E2E BELUM
//
// UAT-052b (Ashby ElevenLabs "GTM Enablement - Onboarding & Operations", 3 Des 2026): UAT-052 membuat pencocokan fakta menjawab negara
// untuk kolom Location bertipe Country, tetapi langkah 1 perencana (jawaban tersimpan menang) berjalan lebih dulu dan mengisi
// "Yogyakarta, Indonesia" dari baris `user_form_answers` kunci "location" (disimpan 29 Nov). Portal menjawab "No results" dan kolom wajib
// itu kosong. Negara dari pengaturan harus menang atas jawaban tersimpan berupa kota; jawaban tersimpan yang persis nama negara tetap dipakai.
// Kontrol dan baris tersimpan di fixture adalah bentuk asli dari hari itu (uat052-ashby-elevenlabs-location.json, uat052b-saved-location-answers.json).

const CONTROL_FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052-ashby-elevenlabs-location.json', import.meta.url), 'utf8'))
const SAVED_FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052b-saved-location-answers.json', import.meta.url), 'utf8'))
const PAGE = 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application'
const locationControl = (extra: Record<string, unknown> = {}) => ({ ...CONTROL_FIXTURE.location, ...extra })

interface PlanOpts {
  settings?: Record<string, unknown>
  answers?: Array<Record<string, unknown>>
  profileLocation?: string
  ai?: Array<{ controlId: string; value: string }>
  retryHints?: unknown
}

async function plan(rawControls: unknown[], opts: PlanOpts = {}) {
  invalidatePlannerContextCache()
  const planner = new ExtensionPlanner(async () => ({ model: 'm', text: JSON.stringify({ actions: opts.ai ?? [] }) }))
  const res = await planner.planForm({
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
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))
  return { res, byId, asked: res.pendingQuestions.map((q: any) => q.label) }
}

const savedRow = (label: string, answer: string) => ({
  question_key: label.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
  question_label: label,
  answer,
})

test('UAT-052b: Location Ashby asli + baris tersimpan asli "Yogyakarta, Indonesia": diisi negara dari pengaturan, bukan kota', async () => {
  const { res, byId, asked } = await plan([locationControl()])
  const a = byId.applify_c_3
  assert.ok(a, `Location harus terisi: ${JSON.stringify(res)}`)
  assert.equal(a.value, 'Indonesia')
  assert.equal(a.source, 'fact')
  assert.equal(a.typeToSearch, true)
  assert.ok(!res.actions.some((x: any) => String(x.value).includes('Yogyakarta')), JSON.stringify(res.actions))
  assert.ok(!asked.includes('Location'), JSON.stringify(asked))
})

test('UAT-052b: negara dari lokasi Profil dipakai bila kolom country di pengaturan kosong', async () => {
  const { byId } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Yogyakarta, Indonesia' })
  assert.equal(byId.applify_c_3?.value, 'Indonesia')
  assert.equal(byId.applify_c_3?.source, 'fact')
})

test('UAT-052b: tanpa negara di pengaturan dan profil, jawaban tersimpan dipakai seperti sebelumnya', async () => {
  const { byId } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Remote' })
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')
  assert.equal(byId.applify_c_3?.source, 'saved')
})

test('UAT-052b: jawaban tersimpan yang persis nama negara tetap dipakai (sebagai jawaban tersimpan)', async () => {
  for (const answer of ['Indonesia', 'Malaysia', 'Singapore']) {
    const { byId } = await plan([locationControl()], { answers: [savedRow('Location', answer)] })
    assert.equal(byId.applify_c_3?.value, answer, answer)
    assert.equal(byId.applify_c_3?.source, 'saved', answer)
  }
})

test('UAT-052b: jawaban tersimpan berupa kota, "kota, negara", teks lain, atau kode telepon kalah dari negara pengaturan', async () => {
  for (const answer of ['Yogyakarta', 'Yogyakarta, Indonesia', 'Jakarta Selatan', 'Daerah Istimewa Yogyakarta', 'Remote', 'Indonesia +62']) {
    const { byId } = await plan([locationControl()], { answers: [savedRow('Location', answer)] })
    assert.equal(byId.applify_c_3?.value, 'Indonesia', answer)
    assert.equal(byId.applify_c_3?.source, 'fact', answer)
  }
})

test('UAT-052b: kolom Location tanpa pertanyaan negara tetap memakai jawaban tersimpan kota (UAT-052 tidak berubah)', async () => {
  const { byId } = await plan([locationControl({ helperText: undefined })])
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')
  assert.equal(byId.applify_c_3?.source, 'saved')
  for (const helperText of ['Which city do you live in?', 'City, Country', 'Kota tempat tinggal Anda']) {
    const r = await plan([locationControl({ helperText })])
    assert.equal(r.byId.applify_c_3?.value, 'Yogyakarta, Indonesia', helperText)
    assert.equal(r.byId.applify_c_3?.source, 'saved', helperText)
  }
})

test('UAT-052b: kolom negara bukan tempat tinggal (kode negara, asal, kewarganegaraan) tidak tersentuh', async () => {
  for (const helperText of ['Country code', 'Country of birth', 'Country of origin', 'Country of citizenship']) {
    const { byId } = await plan([locationControl({ helperText })])
    assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia', helperText)
    assert.equal(byId.applify_c_3?.source, 'saved', helperText)
  }
})

test('UAT-052b: dropdown Location dengan daftar negara memilih Indonesia dari daftar, bukan kota tersimpan', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Indonesia', 'Singapore'] })])
  assert.equal(byId.applify_c_3?.value, 'Indonesia')
  assert.equal(byId.applify_c_3?.source, 'fact')
  assert.equal(byId.applify_c_3?.typeToSearch, undefined)
})

test('UAT-052b: dropdown tanpa pilihan Indonesia dan tanpa Others: jawaban tersimpan lama tidak memaksa isian salah', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Singapore'] })])
  assert.equal(byId.applify_c_3?.value, undefined, JSON.stringify(byId))
})

// Langkah 1 dan 2 dilewati pada putaran kedua (retryHints, mis. setelah `option_not_found` untuk "Yogyakarta, Indonesia"), jadi satu-satunya
// jalur ke jawaban tersimpan adalah token {{saved_answer_N}} yang dipilih model.
const RETRY = [{ controlId: 'applify_c_3', reasons: ['option_not_found'] }]
const OTHER_KEY = { question_key: 'where are you based out of', question_label: 'Where are you based out of?' }

test('UAT-052b: putaran kedua: model yang memilih token {{saved_answer_N}} berisi kota untuk kolom negara tertimpa negara pengaturan', async () => {
  const { byId } = await plan([locationControl()], {
    answers: [{ ...OTHER_KEY, answer: 'Yogyakarta, Indonesia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Indonesia')
  assert.equal(byId.applify_c_3?.source, 'fact')
  assert.equal(byId.applify_c_3?.typeToSearch, true)
})

test('UAT-052b: putaran kedua: token berisi nama negara saja dipakai apa adanya (jalur jawaban tersimpan lama)', async () => {
  const { byId } = await plan([locationControl()], {
    answers: [{ ...OTHER_KEY, answer: 'Malaysia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Malaysia')
})

test('UAT-052b: putaran kedua tanpa negara di pengaturan dan profil: token berisi kota dipakai seperti sebelumnya', async () => {
  const { byId } = await plan([locationControl()], {
    settings: { current_city: 'Yogyakarta', country: '' },
    profileLocation: 'Remote',
    answers: [{ ...OTHER_KEY, answer: 'Yogyakarta, Indonesia' }],
    ai: [{ controlId: 'applify_c_3', value: '{{saved_answer_1}}' }],
    retryHints: RETRY,
  })
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta, Indonesia')
})

test('UAT-052b: isCountryNameOnly dan residenceCountryOverride langsung', () => {
  for (const t of ['Indonesia', 'indonesia', 'Malaysia', 'Singapore', 'United States']) assert.equal(isCountryNameOnly(t), true, t)
  for (const t of ['Yogyakarta', 'Yogyakarta, Indonesia', 'Jakarta', 'Remote', 'Indonesia +62', '', '   ', null, undefined, 42]) assert.equal(isCountryNameOnly(t), false, String(t))
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', 'Indonesia'), 'Indonesia')
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', '  Indonesia '), 'Indonesia')
  assert.equal(residenceCountryOverride('Malaysia', 'Indonesia'), null)
  assert.equal(residenceCountryOverride('Indonesia', 'Indonesia'), null)
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', ''), null)
  assert.equal(residenceCountryOverride('Yogyakarta, Indonesia', undefined), null)
})
