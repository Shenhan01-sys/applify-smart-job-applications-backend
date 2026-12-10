// Tes unit + integrasi ringan untuk services/us-work-authorization.ts, form-autofill.service.ts, approval-answers.service.ts, dan api/routes/ai.ts: jawaban kewarganegaraan AS hanya untuk lowongan di AS.
// Jenis: unit dengan AI diblokir (melempar galat), FakeDb, dan Fastify app.inject. Jalankan: npx tsx --test tests/us-work-authorization.test.ts
// Latar: aturan satu helper dipakai planner ekstensi dan pengisi formulir server; nilai harus persis dan "Non-citizen" tidak pernah menjadi "Yes". Padanan Laravel: tes aturan bisnis dengan data provider + mock layanan AI.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // layanan AI (diblokir di tes)
import { formAutofillService, type FormContext, type FormField } from '../services/form-autofill.service.ts'  // pengisi formulir server beserta tipe konteks dan field
import { buildApprovalAnswers, prepareApprovalAnswers } from '../services/approval-answers.service.ts'  // pembuat kartu persetujuan
import { workAuthorizationFromUsCitizenship as fromPlanner } from '../services/extension-planner.ts'  // helper yang sama diimpor oleh planner ekstensi (alias fromPlanner)
import {
  citizenshipFormAnswer,  // jawaban form untuk kewarganegaraan, deteksi lokasi AS, dan pemetaan nilai ke izin kerja
  isUsJobLocation,
  workAuthorizationFromUsCitizenship,
} from '../services/us-work-authorization.ts'
import { aiRoutes } from '../api/routes/ai.ts'  // rute AI (fill-form)

/**
 * `us_citizenship` (teks bebas, soal Amerika Serikat) dijawab hanya untuk lowongan yang negaranya jelas Amerika Serikat
 * dan hanya dengan nilai persis. Aturannya satu helper (us-work-authorization.ts) yang dipakai planner ekstensi dan
 * FormAutofillService. AI diganti tiruan yang melempar: tidak ada panggilan model di sini.
 */

// Mock: AI diganti fungsi yang melempar galat supaya tidak ada panggilan model nyata di tes ini.
;(aiPipelineService as any).generateAnswer = async () => {
  throw new Error('real AI call blocked in tests')
}

const US = 'San Francisco, CA, United States'  // lokasi lowongan di AS
const settings = (usCitizenship: unknown) => ({ first_name: 'Budi', last_name: 'Uji', us_citizenship: usCitizenship, use_ai: false })  // pengaturan pengguna dengan nilai us_citizenship tertentu
// Pembantu: konteks isi formulir palsu dengan nilai kewarganegaraan dan lokasi lowongan opsional.
const ctx = (usCitizenship: unknown, jobLocation?: string | null): FormContext => ({
  jobTitle: 'Engineer',
  company: 'Acme',
  jobDescription: '',
  userSettings: settings(usCitizenship),
  userProfile: { email: 'x@example.test' },
  ...(jobLocation !== undefined ? { jobLocation } : {}),
})
// Pembantu: field formulir palsu (select bila ada pilihan, jika tidak teks).
const field = (label: string, options?: string[]): FormField => ({
  type: options ? 'select' : 'text',
  label,
  ...(options ? { options } : {}),
})
// Pembantu: isi satu field dengan konteks tertentu.
const fill = (label: string, c: FormContext, options?: string[]) => formAutofillService.fillField(field(label, options), c)

// Pemulihan: sesudah tiap tes, pemblokir AI dipasang lagi.
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => {
    throw new Error('real AI call blocked in tests')
  }
})

// Perilaku: planner ekstensi dan pengisi formulir memakai fungsi yang sama (satu sumber aturan).
test('helper bersama: planner dan form-autofill memakai fungsi yang sama', () => {
  assert.equal(fromPlanner, workAuthorizationFromUsCitizenship)  // referensi fungsi sama
})

// Perilaku helper: nilai persis dan hanya untuk lowongan AS; Non-citizen dan sejenisnya tidak pernah menjadi Yes.
test('helper: nilai persis dan hanya untuk lowongan AS; Non-citizen dan sejenisnya tidak pernah Yes', () => {
  for (const v of ['US Citizen', 'u.s. citizen', 'Citizen', 'Permanent Resident', 'green-card holder', 'Green Card', 'yes', 'Ya']) {  // bentuk yang berarti boleh bekerja di AS
    assert.equal(workAuthorizationFromUsCitizenship(v, US), 'Yes', v)  // dijawab Yes
  }
  for (const v of ['Non-citizen', 'Not a citizen', 'No', 'Citizen of Indonesia', 'Decline', 'H-1B holder', '', null, undefined]) {  // bentuk yang bukan: tidak dijawab
    assert.equal(workAuthorizationFromUsCitizenship(v, US), '', String(v))  // hasil kosong
  }
  for (const loc of ['Jakarta, Indonesia', 'London, United Kingdom', 'Remote', 'Austin, TX', '', null, undefined]) {  // lokasi bukan AS atau tidak jelas
    assert.equal(workAuthorizationFromUsCitizenship('US Citizen', loc), '', String(loc))  // tidak dijawab walau US Citizen
    assert.equal(isUsJobLocation(loc), false, String(loc))  // bukan lokasi AS
  }
  assert.equal(isUsJobLocation('Austin, TX, USA'), true)  // "Austin, TX, USA" dikenali AS
  assert.equal(isUsJobLocation('Amerika Serikat'), true)  // bahasa Indonesia juga
})

// Perilaku helper: pertanyaan dengan pilihan hanya dijawab dari pilihan persis atau Yes; tanpa kecocokan tidak ada jawaban.
test('helper: pertanyaan dengan pilihan hanya dijawab dari pilihan persis atau Yes; tanpa kecocokan kosong dengan keyakinan 0', () => {
  const none = { value: '', confidence: 0 }  // jawaban kosong keyakinan 0
  // pilihan yang persis sama dengan nilai pengguna
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: US, options: ['Non-citizen', 'US Citizen', 'Decline'] }), { value: 'US Citizen', confidence: 0.9 })  // US Citizen dengan pilihan persis
  // nilai "Non-citizen" milik pengguna dijawab dengan pilihan "Non-citizen" yang persis sama, bukan pilihan pertama
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'Non-citizen', jobLocation: US, options: ['US Citizen', 'Non-citizen'] }), { value: 'Non-citizen', confidence: 0.9 })  // Non-citizen: kosong
  // ya/tidak: berhak bekerja -> opsi Yes; tidak berhak -> kosong (tidak ada "No" yang diada-adakan)
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'Permanent Resident', jobLocation: US, options: ['No', 'Yes'], eligibleToWork: true }), { value: 'Yes', confidence: 0.9 })  // Permanent Resident dijawab Yes
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'Non-citizen', jobLocation: US, options: ['Yes', 'No'], eligibleToWork: true }), none)  // Non-citizen tetap kosong
  // tanpa kecocokan: tidak ada opsi pertama atau "Decline"
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: US, options: ['Citizen of another country', 'Decline'] }), none)  // pilihan tak cocok
  // teks bebas
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: US, eligibleToWork: true }), { value: 'Yes', confidence: 0.9 })  // kolom izin kerja
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: US }), { value: 'US Citizen', confidence: 0.9 })  // tanpa pilihan
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'yes', jobLocation: US }), none) // "yes" bukan jawaban kewarganegaraan
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'Non-citizen', jobLocation: US, eligibleToWork: true }), none)  // Non-citizen tidak layak
  // data kosong atau lowongan bukan AS
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: '', jobLocation: US, options: ['Decline'] }), none)  // data kosong
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: 'Jakarta, Indonesia', options: ['US Citizen'] }), none)  // lokasi bukan AS
  assert.deepEqual(citizenshipFormAnswer({ usCitizenship: 'US Citizen', jobLocation: null, options: ['US Citizen'] }), none)  // lokasi null
})

// Perilaku: kewarganegaraan dijawab untuk lowongan AS dengan nilai persis.
test('FormAutofillService: kewarganegaraan dijawab untuk lowongan AS dengan nilai persis', async () => {
  const a = await fill('Citizenship status', ctx('US Citizen', US), ['US Citizen', 'Non-citizen', 'Decline'])  // pilihan US Citizen
  assert.equal(a.value, 'US Citizen')  // jawaban US Citizen
  assert.equal(a.confidence, 0.9)  // keyakinan 0,9
  const b = await fill('Are you eligible to work in the United States?', ctx('Green Card', US), ['Yes', 'No'])  // Green Card untuk pertanyaan izin kerja
  assert.equal(b.value, 'Yes')  // jawaban Yes
  assert.equal(b.source, 'rule')  // sumber aturan
})

// Perilaku: lowongan non-AS, lokasi tidak jelas, atau tanpa lokasi: kosong dengan keyakinan 0.
test('FormAutofillService: lowongan non-AS, lokasi tidak jelas, atau tanpa lokasi: kosong dengan keyakinan 0 (tidak ada Decline atau opsi pertama)', async () => {
  const cases: Array<[string, FormContext]> = [  // lima kasus lokasi
    ['Jakarta, Indonesia', ctx('US Citizen', 'Jakarta, Indonesia')],
    ['London, United Kingdom', ctx('US Citizen', 'London, United Kingdom')],
    ['Remote', ctx('US Citizen', 'Remote')],
    ['tanpa lokasi (undefined)', ctx('US Citizen')],
    ['lokasi null', ctx('US Citizen', null)],
  ]
  for (const [name, c] of cases) {  // tiap kasus
    for (const label of ['Citizenship', 'Are you eligible to work in this country?']) {  // dua pertanyaan
      const r = await fill(label, c, ['Yes', 'No', 'Decline'])  // isi field
      assert.equal(r.value, '', `${name} / ${label}`)  // kosong
      assert.equal(r.confidence, 0, `${name} / ${label}`)  // keyakinan 0
    }
  }
})

// Perilaku: Non-citizen tidak pernah dijawab Yes; data kosong tidak lagi menjadi tebakan.
test('FormAutofillService: Non-citizen tidak pernah dijawab Yes; data kosong tidak lagi menjadi "Decline"', async () => {
  const nc = await fill('Are you eligible to work in the US?', ctx('Non-citizen', US), ['Yes', 'No'])  // Non-citizen
  assert.equal(nc.value, '')  // kosong
  assert.equal(nc.confidence, 0)  // keyakinan 0
  const nc2 = await fill('Citizenship', ctx('Not a citizen', US), ['US Citizen', 'Other'])  // Not a citizen
  assert.equal(nc2.value, '')
  const empty = await fill('Citizenship', ctx('', US), ['US Citizen', 'Decline'])  // data kosong
  assert.equal(empty.value, '')  // kosong
  assert.equal(empty.confidence, 0)  // keyakinan 0
})

// Perilaku: "eligible to work in the United States/this country" tidak lagi ditangkap aturan provinsi atau negara.
test('FormAutofillService: "eligible to work in the United States/this country" tidak lagi jatuh ke aturan negara bagian atau negara; "Country of citizenship" tidak dijawab dari negara domisili', async () => {
  const base = { ...ctx('US Citizen', US), userSettings: { ...settings('US Citizen'), state: 'Jawa Tengah', country: 'Indonesia' } }  // pengaturan dengan provinsi dan negara terisi
  const eligibleUs = await fill('Are you eligible to work in the United States?', base, ['Yes', 'No'])  // eligible di AS
  assert.equal(eligibleUs.value, 'Yes') // dulu: nama provinsi karena label memuat "state"
  const eligibleCountry = await fill('Are you eligible to work in this country?', base, ['Yes', 'No'])  // eligible di negara ini
  assert.equal(eligibleCountry.value, 'Yes') // dulu: "Indonesia" karena label memuat "country"
  // Dulu dijawab dengan negara domisili ("Indonesia"). Kewarganegaraan adalah fakta pribadi (27 November 2026): negara
  // domisili bukan kewarganegaraan, jadi pertanyaan ini kosong dan wajib dicek.
  const countryOfCitizenship = await fill('Country of citizenship', base)  // negara kewarganegaraan: tidak diisi
  assert.equal(countryOfCitizenship.value, '')  // kosong
  assert.equal(countryOfCitizenship.confidence, 0)  // keyakinan 0
  assert.equal(countryOfCitizenship.needsReview, true)  // wajib ditinjau
  // Pertanyaan negara biasa tetap memakai aturan negara.
  assert.equal((await fill('Country', base)).value, 'Indonesia')  // label "Country" biasa tetap terisi Indonesia
})

// Perilaku: lokasi lowongan dari tabel jobs sampai ke FormContext.jobLocation di kartu persetujuan.
test('approval-answers: lokasi lowongan dari tabel jobs sampai ke FormContext.jobLocation', async () => {
  const seen: Array<string | null | undefined> = []  // lokasi yang dilihat pengisi palsu
  const filler = async (f: FormField, c: FormContext) => {  // pengisi palsu yang merekam lokasi
    seen.push(c.jobLocation)  // catat lokasi
    return { field: f, value: '', confidence: 0, source: 'default' as const, needsReview: true }
  }
  await buildApprovalAnswers(  // kartu dengan lowongan di Austin
    { settings: { first_name: 'A', last_name: 'B' }, profile: { email: 'a@b.test' }, job: { title: 'T', company: 'C', description: '', location: 'Austin, TX, USA' } },
    filler
  )
  assert.ok(seen.length > 0)  // pengisi dipanggil
  assert.ok(seen.every((l) => l === 'Austin, TX, USA'))  // semua melihat lokasi Austin

  seen.length = 0
  const db = new FakeDb({ jobs: [{ id: 'j1', description: 'd', location: 'Jakarta, Indonesia' }] })  // lowongan di database dengan lokasi Jakarta
  await prepareApprovalAnswers(db, { userId: 'u1', jobId: 'j1', jobTitle: 'T', company: 'C' }, filler)  // siapkan jawaban dari database
  assert.ok(seen.length > 0)  // pengisi dipanggil
  assert.ok(seen.every((l) => l === 'Jakarta, Indonesia'))  // semua melihat lokasi Jakarta
})

// Perilaku (rute POST /api/ai/fill-form): tanpa jobLocation, pertanyaan kewarganegaraan tidak dijawab; dengan lokasi AS dijawab.
test('POST /api/ai/fill-form: tanpa jobLocation di konteks, pertanyaan kewarganegaraan tidak dijawab', async () => {
  const app = Fastify()  // aplikasi Fastify tanpa port
  app.addHook('preHandler', async (req) => {  // pengait pengguna palsu
    ;(req as any).user = { id: 'u1' }
  })
  const guard = { check: async () => ({ quota: { quota: 10, used: 0, remaining: 10, allowed: true } }), recordDraft: async () => {} }  // penjaga kuota palsu yang selalu mengizinkan
  await app.register(aiRoutes, { prefix: '/api/ai', guard })  // daftarkan rute AI
  const base = { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: settings('US Citizen'), userProfile: {} }  // konteks dasar tanpa lokasi
  const fields = [field('Citizenship', ['US Citizen', 'Decline'])]  // satu field kewarganegaraan

  const noLoc = await app.inject({ method: 'POST', url: '/api/ai/fill-form', payload: { fields, context: base } })  // tanpa lokasi
  assert.equal(noLoc.statusCode, 200)  // 200 OK
  assert.equal(noLoc.json().results[0].value, '')  // kosong
  assert.equal(noLoc.json().results[0].confidence, 0)  // keyakinan 0

  const us = await app.inject({ method: 'POST', url: '/api/ai/fill-form', payload: { fields, context: { ...base, jobLocation: US } } })  // dengan lokasi AS
  assert.equal(us.json().results[0].value, 'US Citizen')  // dijawab US Citizen
  await app.close()  // tutup aplikasi
})
