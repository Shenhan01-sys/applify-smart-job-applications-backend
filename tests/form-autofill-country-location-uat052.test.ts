// Berkas tes ini menguji: services/ai-pipeline.service.ts, services/form-autofill.service.ts. Isinya 4 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: model AI dipalsukan (stub).
// Jalankan dengan npx tsx --test pada berkas tes ini.
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { test, afterEach } from 'node:test'  // Impor test, afterEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // Impor aiPipelineService dari ../services/ai-pipeline.service.ts
import { formAutofillService } from '../services/form-autofill.service.ts'  // Impor formAutofillService dari ../services/form-autofill.service.ts

// STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/form-autofill-country-location-uat052.test.ts) | E2E BELUM
// Pengisi formulir server punya kesalahan serupa dengan perencana ekstensi: label yang memuat "location" selalu dijawab kota
// (`current_city`) walau labelnya sendiri menanyakan negara tempat tinggal. Pengaturan Hans: current_city Yogyakarta, country Indonesia.

;(aiPipelineService as any).generateAnswer = async () => {  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
  throw new Error('real AI call blocked in tests')
}
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => {  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
    throw new Error('real AI call blocked in tests')
  }
})

const SETTINGS = { current_city: 'Yogyakarta', country: 'Indonesia' }  // Data uji SETTINGS
const ctx = (userSettings: Record<string, unknown>) => ({ jobTitle: 'T', company: 'C', jobDescription: '', userSettings, userProfile: {} }) as any  // Pembantu tes: fungsi ctx
const fill = (label: string, settings: Record<string, unknown> = SETTINGS) => formAutofillService.fillField({ type: 'text', label }, ctx(settings))  // Pembantu tes: fungsi fill

// Skenario uji: label Location yang menanyakan negara tempat tinggal dijawab negara
test('UAT-052: label Location yang menanyakan negara tempat tinggal dijawab negara', async () => {
  for (const label of [
    "Location - country you're currently residing in",
    'Location (Country you currently reside in)',
    'Lokasi (negara tempat tinggal saat ini)',
    'Location: country of residence',
  ]) {
    const res = await fill(label)  // Panggil fill
    assert.equal(res.value, 'Indonesia', label)  // Cek: res.value sama dengan 'Indonesia'
    assert.equal(res.source, 'rule', label)  // Cek: res.source sama dengan 'rule'
  }
})

// Skenario uji: label Location polos, City, dan "city, country" tetap dijawab kota
test('UAT-052: label Location polos, City, dan "city, country" tetap dijawab kota', async () => {
  for (const label of ['Location', 'Current location', 'City', 'Location (city, country)', 'Which city do you live in?']) {  // Ulangi untuk tiap data uji
    const res = await fill(label)  // Panggil fill
    assert.equal(res.value, 'Yogyakarta', label)  // Cek: res.value sama dengan 'Yogyakarta'
  }
})

// Skenario uji: pertanyaan negara tempat tinggal tanpa data negara dikosongkan berkeyakinan 0, bukan kota
test('UAT-052: pertanyaan negara tempat tinggal tanpa data negara dikosongkan berkeyakinan 0, bukan kota', async () => {
  const res = await fill('Location - country you currently reside in', { current_city: 'Yogyakarta', country: '' })  // Panggil fill
  assert.equal(res.value, '')  // Cek: res.value sama dengan ''
  assert.equal(res.confidence, 0)  // Cek: res.confidence sama dengan 0
})

// Skenario uji: label Country polos dan negara kode telepon tidak berubah
test('UAT-052: label Country polos dan negara kode telepon tidak berubah', async () => {
  assert.equal((await fill('Country')).value, 'Indonesia')  // Cek: (await fill('Country')).value sama dengan 'Indonesia'
  const code = await fill('Location country code')  // Panggil fill
  assert.notEqual(code.value, 'Indonesia', 'kode negara telepon bukan pertanyaan tempat tinggal')  // Cek: code.value tidak sama dengan 'Indonesia' (kode negara telepon bukan pertanyaan tempat tinggal)
})
