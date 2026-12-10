// Tes unit dan integrasi untuk ExtensionPlanner pada kolom Location: kolom yang menanyakan negara tempat tinggal dijawab negara, sedangkan yang menanyakan kota tetap dijawab kota (services/extension-planner.ts, asksForResidenceCountryText).
// Data kontrol dari fixture JSON bentuk nyata portal Ashby (tidak diubah). Model AI dipalsukan dengan fungsi yang menangkap prompt. Padanan Laravel: unit test pemilih jawaban. Jalankan dengan npx tsx --test pada berkas tes ini.
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import { ExtensionPlanner, invalidatePlannerContextCache, asksForResidenceCountry } from '../services/extension-planner.js'  // Impor ExtensionPlanner, invalidatePlannerContextCache, asksForR... dari ../services/extension-planner.js
import { asksForResidenceCountryText } from '../services/country-question.js'  // Impor asksForResidenceCountryText dari ../services/country-question.js
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-country-location-uat052.test.ts) | E2E BELUM
//
// UAT-052 (ElevenLabs "GTM Enablement - Onboarding & Operations", Ashby, 3 Des 2026 15:44-15:55 UTC): kolom wajib "Location" adalah
// combobox pencarian bertipe Location dengan locationTypes ["Country"] dan deskripsi "Country you're currently residing in". Daftar sarannya hanya
// berisi negara. Perencana menjawab kota ("Yogyakarta", dari blok kota UAT-031 yang cocok pada label "Location") sehingga portal menampilkan
// "No results", ekstensi mencatat `select option_not_found`, dan lamaran berhenti `partly_filled`. Bentuk kontrol di fixture adalah keluaran asli
// pembaca formulir ekstensi pada DOM yang dibaca dari halaman publik (lihat tests/fixtures/uat052-ashby-elevenlabs-location.json).

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/uat052-ashby-elevenlabs-location.json', import.meta.url), 'utf8'))  // Baca fixture kontrol Location
const PAGE = 'https://jobs.ashbyhq.com/ElevenLabs/24710bb7-62de-48d4-82c5-748c0d8aade2/application'  // Konstanta data uji PAGE
const locationControl = (extra: Record<string, unknown> = {}) => ({ ...FIXTURE.location, ...extra })  // Pembuat kontrol Location dengan penimpa

// Pembantu: jalankan planner dan kembalikan hasil, aksi, dan pertanyaan
async function plan(rawControls: unknown[], opts: { settings?: Record<string, unknown>; profileLocation?: string } = {}) {
  invalidatePlannerContextCache()
  let prompt = ''  // Prompt yang dilihat AI
  const planner = new ExtensionPlanner(async (req: any) => {  // Planner dengan model palsu
    prompt = String(req.system ?? '') + String(req.user ?? '')
    return { model: 'm', text: JSON.stringify({ actions: [] }) }
  })
  const res = await planner.planForm({  // Minta rencana pengisian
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
  const byId = Object.fromEntries(res.actions.map((a: any) => [a.controlId, a]))  // Peta controlId ke aksi
  return { res, byId, prompt, asked: res.pendingQuestions.map((q: any) => q.label) }
}

// Tes: kontrol Location dengan helperText negara tempat tinggal dijawab negara
test('UAT-052: kontrol asli Location (helperText "Country you\'re currently residing in") dijawab negara, bukan kota', async () => {
  const { res, byId, asked } = await plan([locationControl()])  // Jalankan
  const a = byId.applify_c_3  // Aksi untuk kontrol itu
  assert.ok(a, `Location harus terisi: ${JSON.stringify(res)}`)  // Cek: a bernilai benar
  assert.equal(a.value, 'Indonesia', 'daftar saran Ashby hanya berisi negara')  // Cek: a.value sama dengan 'Indonesia' (daftar saran Ashby hanya berisi negara)
  assert.notEqual(a.value, 'Yogyakarta')  // Cek: a.value tidak sama dengan 'Yogyakarta'
  assert.equal(a.source, 'fact')  // Cek: a.source sama dengan 'fact'
  assert.ok(!asked.includes('Location'), JSON.stringify(asked))  // Cek: asked.includes('Location') bernilai salah
})

// Tes: kolom Location tanpa pertanyaan negara tetap dijawab kota
test('UAT-052: kolom Location tanpa pertanyaan negara tetap dijawab kota (UAT-031 tidak berubah)', async () => {
  const { byId } = await plan([locationControl({ helperText: undefined })])  // Jalankan
  assert.equal(byId.applify_c_3.value, 'Yogyakarta')  // Cek: byId.applify_c_3.value sama dengan 'Yogyakarta'
  assert.equal(byId.applify_c_3.typeToSearch, true)  // Cek: byId.applify_c_3.typeToSearch sama dengan true
})

// Tes: helperText yang menanyakan kota atau city, country tetap dijawab kota
test('UAT-052: helperText yang menanyakan kota atau "city, country" tetap dijawab kota', async () => {
  for (const helperText of ['Which city do you live in?', 'City, Country', 'Kota tempat tinggal Anda', 'Your town and country']) {  // Untuk tiap helperText
    const { byId } = await plan([locationControl({ helperText })])  // Jalankan
    assert.equal(byId.applify_c_3?.value, 'Yogyakarta', helperText)  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta'
  }
})

// Tes: label City dengan helperText menyebut negara tetap kota
test('UAT-052: label City dengan helperText menyebut negara tetap kota', async () => {
  const { byId } = await plan([locationControl({ label: 'City', helperText: 'Country you are currently residing in' })])  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Yogyakarta')  // Cek: byId.applify_c_3?.value sama dengan 'Yogyakarta'
})

// Tes: label yang sendiri menanyakan negara tempat tinggal pada kotak cari dijawab negara
test('UAT-052: label yang sendiri menanyakan negara tempat tinggal pada kotak cari dijawab negara', async () => {
  for (const label of ["Country you're currently residing in", 'Which country are you based in?', 'Negara tempat tinggal Anda saat ini']) {  // Untuk tiap label
    const { byId } = await plan([locationControl({ label, helperText: undefined })])  // Jalankan
    assert.equal(byId.applify_c_3?.value, 'Indonesia', label)  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
  }
})

// Tes: dropdown bernama Location dengan daftar negara memilih Indonesia dari daftar
test('UAT-052: dropdown bernama Location dengan daftar negara memilih Indonesia dari daftar', async () => {
  const { byId } = await plan([locationControl({ searchable: undefined, options: ['Malaysia', 'Indonesia', 'Singapore'] })])  // Jalankan
  assert.equal(byId.applify_c_3?.value, 'Indonesia')  // Cek: byId.applify_c_3?.value sama dengan 'Indonesia'
})

// Tes: tanpa negara di profil, kolom negara tidak diisi kota dan ditanyakan ke pengguna
test('UAT-052: tanpa negara di profil, kolom negara tidak diisi kota dan ditanyakan ke pengguna', async () => {
  const { byId, asked } = await plan([locationControl()], { settings: { current_city: 'Yogyakarta', country: '' }, profileLocation: 'Remote' })  // Jalankan
  assert.equal(byId.applify_c_3, undefined, JSON.stringify(byId))  // Cek: byId.applify_c_3 sama dengan undefined
  assert.ok(asked.includes('Location'), JSON.stringify(asked))  // Cek: asked.includes('Location') bernilai benar
})

// Tes: negara kode telepon, kelahiran, asal, kewarganegaraan, dan kode negara bukan pertanyaan tempat tinggal
test('UAT-052: negara kode telepon, kelahiran, asal, kewarganegaraan, dan kode negara bukan pertanyaan tempat tinggal', () => {
  const c = (over: Record<string, unknown>) => ({ ...locationControl(), ...over }) as any  // Pembuat kontrol dari kolom Location
  assert.equal(asksForResidenceCountry(c({})), true)  // Cek: asksForResidenceCountry(c({})) sama dengan true
  for (const helperText of ['Country code', 'Country of birth', 'Country of origin', 'Your nationality', 'Country of citizenship', 'Include dial code', 'Country you are applying to']) {  // Untuk tiap helperText
    assert.equal(asksForResidenceCountry(c({ helperText })), false, helperText)  // Cek: asksForResidenceCountry(c({ helperText })) sama dengan false
  }
  assert.equal(asksForResidenceCountry(c({ label: 'Country', helperText: undefined })), false, 'label Country polos ditangani COUNTRY_LABEL_RE')  // Cek: asksForResidenceCountry(c({ label: 'Country', helperText: undefined })) sama dengan false
  assert.equal(asksForResidenceCountry(c({ label: 'Nationality', helperText: undefined })), false)
  assert.equal(asksForResidenceCountry(c({ kind: 'radio' })), false)  // Cek: asksForResidenceCountry(c({ kind: 'radio' })) sama dengan false
  assert.equal(asksForResidenceCountry(c({ kind: 'textarea' })), false)  // Cek: asksForResidenceCountry(c({ kind: 'textarea' })) sama dengan false
})

// Tes: asksForResidenceCountryText dipakai bersama
test('UAT-052: asksForResidenceCountryText dipakai bersama (label Location, label berkata negara, label biasa)', () => {
  assert.equal(asksForResidenceCountryText({ label: 'Location', asked: "Location Country you're currently residing in", locationLabel: true }), true)
  assert.equal(asksForResidenceCountryText({ label: 'Location', asked: 'Location', locationLabel: true }), false)
  assert.equal(asksForResidenceCountryText({ label: 'Country', asked: 'Country', locationLabel: false }), false)
  assert.equal(asksForResidenceCountryText({ label: 'Where do you live? Country', asked: 'Where do you live? Country', locationLabel: false }), true)
})

// Tes: prompt model memuat aturan negara bila ada kontrol yang diserahkan ke model
test('UAT-052: prompt model memuat aturan negara bila ada kontrol yang diserahkan ke model', async () => {
  // Kolom teks bebas biasa tetap sampai ke model; aturan negara ikut di prompt sistem.
  const { prompt } = await plan([{ controlId: 'q1', kind: 'text', label: 'Anything else you want to share?', required: false, options: [], placeholder: '', groupLabel: '', name: '', inputType: 'text', currentValue: '' }])
  assert.match(prompt, /menanyakan NEGARA/)  // Cek: prompt cocok dengan pola /menanyakan NEGARA/
})
