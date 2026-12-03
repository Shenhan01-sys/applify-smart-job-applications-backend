import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'
import { formAutofillService } from '../services/form-autofill.service.ts'

// STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/form-autofill-country-location-uat052.test.ts) | E2E BELUM
// Pengisi formulir server punya kesalahan serupa dengan perencana ekstensi: label yang memuat "location" selalu dijawab kota
// (`current_city`) walau labelnya sendiri menanyakan negara tempat tinggal. Pengaturan Hans: current_city Yogyakarta, country Indonesia.

;(aiPipelineService as any).generateAnswer = async () => {
  throw new Error('real AI call blocked in tests')
}
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => {
    throw new Error('real AI call blocked in tests')
  }
})

const SETTINGS = { current_city: 'Yogyakarta', country: 'Indonesia' }
const ctx = (userSettings: Record<string, unknown>) => ({ jobTitle: 'T', company: 'C', jobDescription: '', userSettings, userProfile: {} }) as any
const fill = (label: string, settings: Record<string, unknown> = SETTINGS) => formAutofillService.fillField({ type: 'text', label }, ctx(settings))

test('UAT-052: label Location yang menanyakan negara tempat tinggal dijawab negara', async () => {
  for (const label of [
    "Location - country you're currently residing in",
    'Location (Country you currently reside in)',
    'Lokasi (negara tempat tinggal saat ini)',
    'Location: country of residence',
  ]) {
    const res = await fill(label)
    assert.equal(res.value, 'Indonesia', label)
    assert.equal(res.source, 'rule', label)
  }
})

test('UAT-052: label Location polos, City, dan "city, country" tetap dijawab kota', async () => {
  for (const label of ['Location', 'Current location', 'City', 'Location (city, country)', 'Which city do you live in?']) {
    const res = await fill(label)
    assert.equal(res.value, 'Yogyakarta', label)
  }
})

test('UAT-052: pertanyaan negara tempat tinggal tanpa data negara dikosongkan berkeyakinan 0, bukan kota', async () => {
  const res = await fill('Location - country you currently reside in', { current_city: 'Yogyakarta', country: '' })
  assert.equal(res.value, '')
  assert.equal(res.confidence, 0)
})

test('UAT-052: label Country polos dan negara kode telepon tidak berubah', async () => {
  assert.equal((await fill('Country')).value, 'Indonesia')
  const code = await fill('Location country code')
  assert.notEqual(code.value, 'Indonesia', 'kode negara telepon bukan pertanyaan tempat tinggal')
})
