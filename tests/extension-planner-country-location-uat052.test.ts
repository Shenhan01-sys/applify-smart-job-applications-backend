import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ExtensionPlanner, invalidatePlannerContextCache, asksForResidenceCountry } from '../services/extension-planner.js'
import { asksForResidenceCountryText } from '../services/country-question.js'
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'

// STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-country-location-uat052.test.ts) | E2E BELUM
//
// UAT-052 (ElevenLabs "GTM Enablement - Onboarding & Operations", Ashby, 3 Des 2026 15:44-15:55 UTC): kolom wajib "Location" adalah
// combobox pencarian bertipe Location dengan locationTypes ["Country"] dan deskripsi "Country you're currently residing in". Daftar sarannya hanya
// berisi negara. Perencana menjawab kota ("Yogyakarta", dari blok kota UAT-031 yang cocok pada label "Location") sehingga portal menampilkan
// "No results", ekstensi mencatat `select option_not_found`, dan lamaran berhenti `partly_filled`. Bentuk kontrol di fixture adalah keluaran asli
// pembaca formulir ekstensi pada DOM yang dibaca dari halaman publik (lihat tests/fixtures/uat052-ashby-elevenlabs-location.json).

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052-ashby-elevenlabs-location.json', import.meta.url), 'utf8'))
const PAGE = 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application'
const locationControl = (extra: Record<string, unknown> = {}) => ({ ...FIXTURE.location, ...extra })

async function plan(rawControls: unknown[], opts: { settings?: Record<string, unknown>; profileLocation?: string } = {}) {
  invalidatePlannerContextCache()
  let prompt = ''
  const planner = new ExtensionPlanner(async (req: any) => {
    prompt = String(req.system ?? '') + String(req.user ?? '')
    return { model: 'm', text: JSON.stringify({ actions: [] }) }
  })
  const res = await planner.planForm({
    db: makeExtensionTestDb({
      jobs: [{ id: 'job-eleven', title: 'GTM Enablement - Onboarding & Operations', company: 'ElevenLabs', description: '', location: 'London' }],
      profiles: [{ id: USER_ID, full_name: 'Hans Gunawan', skills: [], location: opts.profileLocation ?? FIXTURE.user.profile_location }],
      user_automation_settings: [{ user_id: USER_ID, email: 'hans@example.id', ...(opts.settings ?? FIXTURE.user.settings) }],
      user_form_answers: [],
    }).db,
    userId: USER_ID,
    jobId: 'job-eleven',
    pageUrl: PAGE,
    rawControls,
  })
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))
  return { res, byId, prompt, asked: res.pendingQuestions.map((q: any) => q.label) }
}

test('UAT-052: kontrol asli Location (helperText "Country you\'re currently residing in") dijawab negara, bukan kota', async () => {
  const { res, byId, asked } = await plan([locationControl()])
  const a = byId.applify_c_3
  assert.ok(a, `Location harus terisi: ${JSON.stringify(res)}`)
  assert.equal(a.value, 'Indonesia', 'daftar saran Ashby hanya berisi negara')
  assert.notEqual(a.value, 'Yogyakarta')
  assert.equal(a.source, 'fact')
  assert.ok(!asked.includes('Location'), JSON.stringify(asked))
})

test('UAT-052: kolom Location tanpa pertanyaan negara tetap dijawab kota (UAT-031 tidak berubah)', async () => {
  const { byId } = await plan([locationControl({ helperText: undefined })])
  assert.equal(byId.applify_c_3.value, 'Yogyakarta')
  assert.equal(byId.applify_c_3.typeToSearch, true)
})

test('UAT-052: helperText yang menanyakan kota atau "city, country" tetap dijawab kota', async () => {
  for (const helperText of ['Which city do you live in?', 'City, Country', 'Kota tempat tinggal Anda', 'Your town and country']) {
    const { byId } = await plan([locationControl({ helperText })])
    assert.equal(byId.applify_c_3?.value, 'Yogyakarta', helperText)
  }
})

test('UAT-052: label City dengan helperText menyebut negara tetap kota', async () => {
  const { byId } = await plan([locationControl({ label: 'City', helperText: 'Country you are currently residing in' })])
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta')
})

test('UAT-052: label yang sendiri menanyakan negara tempat tinggal pada kotak cari dijawab negara', async () => {
  for (const label of ["Country you're currently residing in", 'Which country are you based in?', 'Negara tempat tinggal Anda saat ini']) {
    const { byId } = await plan([locationControl({ label, helperText: undefined })])
    assert.equal(byId.applify_c_3?.value, 'Indonesia', label)
  }
})

test('UAT-052: dropdown bernama Location dengan daftar negara memilih Indonesia dari daftar', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Indonesia', 'Singapore'] })])
  assert.equal(byId.applify_c_3?.value, 'Indonesia')
})

test('UAT-052: tanpa negara di profil, kolom negara tidak diisi kota dan ditanyakan ke pengguna', async () => {
  const { byId, asked } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Remote' })
  assert.equal(byId.applify_c_3, undefined, JSON.stringify(byId))
  assert.ok(asked.includes('Location'), JSON.stringify(asked))
})

test('UAT-052: negara kode telepon, kelahiran, asal, kewarganegaraan, dan kode negara bukan pertanyaan tempat tinggal', () => {
  const c = (over: Record<string, unknown>) => ({ ...locationControl(), ...over }) as any
  assert.equal(asksForResidenceCountry(c({})), true)
  for (const helperText of ['Country code', 'Country of birth', 'Country of origin', 'Your nationality', 'Country of citizenship', 'Include dial code', 'Country you are applying to']) {
    assert.equal(asksForResidenceCountry(c({ helperText })), false, helperText)
  }
  assert.equal(asksForResidenceCountry(c({ label: 'Country', helperText: undefined })), false, 'label Country polos ditangani COUNTRY_LABEL_RE')
  assert.equal(asksForResidenceCountry(c({ label: 'Nationality', helperText: undefined })), false)
  assert.equal(asksForResidenceCountry(c({ kind: 'radio' })), false)
  assert.equal(asksForResidenceCountry(c({ kind: 'textarea' })), false)
})

test('UAT-052: asksForResidenceCountryText dipakai bersama (label Location, label berkata negara, label biasa)', () => {
  assert.equal(asksForResidenceCountryText({ label: 'Location', asked: "Location Country you're currently residing in", locationLabel: true }), true)
  assert.equal(asksForResidenceCountryText({ label: 'Location', asked: 'Location', locationLabel: true }), false)
  assert.equal(asksForResidenceCountryText({ label: 'Country', asked: 'Country', locationLabel: false }), false)
  assert.equal(asksForResidenceCountryText({ label: 'Where do you live? Country', asked: 'Where do you live? Country', locationLabel: false }), true)
})

test('UAT-052: prompt model memuat aturan negara bila ada kontrol yang diserahkan ke model', async () => {
  // Kolom teks bebas biasa tetap sampai ke model; aturan negara ikut di prompt sistem.
  const { prompt } = await plan([{ controlId: 'q1', kind: 'text', label: 'Anything else you want to share?', required: false, options: [], placeholder: '', groupLabel: '', name: '', inputType: 'text', currentValue: '' }])
  assert.match(prompt, /menanyakan NEGARA/)
})
