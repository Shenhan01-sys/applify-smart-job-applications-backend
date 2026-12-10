// Berkas tes ini menguji: services/ai-pipeline.service.ts, services/form-autofill.service.ts, services/approval-answers.service.ts. Isinya 6 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: model AI dipalsukan (stub).
// Jalankan: npx tsx --test tests/form-autofill-numbers.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { test, afterEach } from 'node:test'  // Impor test, afterEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { aiPipelineService } from '../services/ai-pipeline.service.ts'  // Impor aiPipelineService dari ../services/ai-pipeline.service.ts
import { formAutofillService, positiveSettingNumber } from '../services/form-autofill.service.ts'  // Impor formAutofillService, positiveSettingNumber dari ../services/form-autofill.service.ts
import { buildApprovalAnswers } from '../services/approval-answers.service.ts'  // Impor buildApprovalAnswers dari ../services/approval-answers.service.ts

/**
 * Gaji dan masa pemberitahuan tidak pernah dijawab "0" dan tidak diada-adakan (30 hari): hanya nilai yang tersimpan
 * yang dipakai, selain itu kosong dengan keyakinan 0 dan pengguna yang mengisi.
 */

;(aiPipelineService as any).generateAnswer = async () => {  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
  throw new Error('real AI call blocked in tests')
}
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = async () => {  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
    throw new Error('real AI call blocked in tests')
  }
})

const ctx = (userSettings: Record<string, unknown>) => ({ jobTitle: 'T', company: 'C', jobDescription: '', userSettings, userProfile: {} }) as any  // Pembantu tes: fungsi ctx
const fill = (label: string, settings: Record<string, unknown>) => formAutofillService.fillField({ type: 'text', label }, ctx(settings))  // Pembantu tes: fungsi fill

// Skenario uji: positiveSettingNumber: hanya angka positif yang dihitung
test('positiveSettingNumber: hanya angka positif yang dihitung', () => {
  for (const v of [null, undefined, '', '  ', 0, '0', -1, '-5', Number.NaN, 'abc', Infinity]) {  // Ulangi untuk tiap data uji
    assert.equal(positiveSettingNumber(v), null, String(v))  // Cek: positiveSettingNumber(v) sama dengan null
  }
  assert.equal(positiveSettingNumber(9000000), 9000000)  // Cek: positiveSettingNumber(9000000) sama dengan 9000000
  assert.equal(positiveSettingNumber('7500000'), 7500000)  // Cek: positiveSettingNumber('7500000') sama dengan 7500000
  assert.equal(positiveSettingNumber(' 14 '), 14)  // Cek: positiveSettingNumber(' 14 ') sama dengan 14
})

// Skenario uji: gaji diharapkan dan gaji sekarang: 0, kosong, atau tidak ada = kosong berkeyakinan 0
test('gaji diharapkan dan gaji sekarang: 0, kosong, atau tidak ada = kosong berkeyakinan 0', async () => {
  for (const label of ['Expected salary', 'Desired salary', 'Salary expectation', 'Current CTC', 'Current salary']) {  // Ulangi untuk tiap data uji
    for (const settings of [{}, { desired_salary: 0, current_ctc: 0 }, { desired_salary: null, current_ctc: null }, { desired_salary: '', current_ctc: '' }, { desired_salary: Number.NaN, current_ctc: Number.NaN }]) {  // Ulangi untuk tiap data uji
      const res = await fill(label, settings)  // Panggil fill
      assert.equal(res.value, '', `${label} ${JSON.stringify(settings)}`)  // Cek: res.value sama dengan ''
      assert.equal(res.confidence, 0, `${label} ${JSON.stringify(settings)}`)  // Cek: res.confidence sama dengan 0
    }
  }
})

// Skenario uji: gaji: nilai tersimpan dipakai apa adanya dengan keyakinan 0,9; gaji sekarang membaca current_ctc
test('gaji: nilai tersimpan dipakai apa adanya dengan keyakinan 0,9; gaji sekarang membaca current_ctc', async () => {
  const settings = { desired_salary: 9500000, current_ctc: '6000000' }
  const want = await fill('Expected salary', settings)  // Panggil fill
  assert.deepEqual([want.value, want.confidence], ['9500000', 0.9])  // Cek: [want.value, want.confidence] berisi sama persis dengan ['9500000', 0.9]
  const current = await fill('Current CTC', settings)  // Panggil fill
  assert.deepEqual([current.value, current.confidence], ['6000000', 0.9])  // Cek: [current.value, current.confidence] berisi sama persis dengan ['6000000', 0.9]
})

// STATUS UAT-051: 0 bukan lagi "kosong" untuk masa pemberitahuan (0 = bisa langsung, tests/notice-period-zero.test.ts); yang kosong: tidak ada, null, teks kosong, NaN, negatif.
test('masa pemberitahuan tidak diada-adakan 30 hari: kosong atau tidak ada = kosong berkeyakinan 0', async () => {
  for (const label of ['Notice period', 'Notice period (days)', 'Notice period in months', 'Notice period in weeks', 'Availability to start']) {  // Ulangi untuk tiap data uji
    for (const settings of [{}, { notice_period: null }, { notice_period: '' }, { notice_period: Number.NaN }, { notice_period: -5 }]) {  // Ulangi untuk tiap data uji
      const res = await fill(label, settings)  // Panggil fill
      assert.equal(res.value, '', `${label} ${JSON.stringify(settings)}`)  // Cek: res.value sama dengan ''
      assert.equal(res.confidence, 0, `${label} ${JSON.stringify(settings)}`)  // Cek: res.confidence sama dengan 0
    }
  }
})

// Skenario uji: masa pemberitahuan: nilai tersimpan dipakai dalam hari, minggu, atau bulan; satuan yang jadi 0 dikosongkan
test('masa pemberitahuan: nilai tersimpan dipakai dalam hari, minggu, atau bulan; satuan yang jadi 0 dikosongkan', async () => {
  const days = await fill('Notice period', { notice_period: 45 })  // Panggil fill
  assert.deepEqual([days.value, days.confidence], ['45', 0.9])  // Cek: [days.value, days.confidence] berisi sama persis dengan ['45', 0.9]
  const months = await fill('Notice period in months', { notice_period: 60 })  // Panggil fill
  assert.deepEqual([months.value, months.confidence], ['2', 0.9])  // Cek: [months.value, months.confidence] berisi sama persis dengan ['2', 0.9]
  const weeks = await fill('Notice period in weeks', { notice_period: 21 })  // Panggil fill
  assert.deepEqual([weeks.value, weeks.confidence], ['3', 0.9])  // Cek: [weeks.value, weeks.confidence] berisi sama persis dengan ['3', 0.9]
  // 14 hari kurang dari satu bulan: jangan menjawab "0 bulan".
  const shortMonths = await fill('Notice period in months', { notice_period: 14 })
  assert.deepEqual([shortMonths.value, shortMonths.confidence], ['', 0])  // Cek: [shortMonths.value, shortMonths.confidence] berisi sama persis dengan ['', 0]
})

// Skenario uji: jawaban persetujuan: gaji bernilai 0 dan notice period kosong dikosongkan dan wajib dicek; nilai positif tetap dijawab
test('jawaban persetujuan: gaji bernilai 0 dan notice period kosong dikosongkan dan wajib dicek; nilai positif tetap dijawab', async () => {
  const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.' }
  const base = { first_name: 'Budi', last_name: 'Uji', phone_number: '+628111111111', current_city: 'Yogyakarta', years_of_experience: '3', require_visa: 'no', linkedin_url: 'https://linkedin.example/in/budi' }
  const find = (rows: any[], part: string) => rows.find((r) => r.question.includes(part))  // Pembantu tes: fungsi find

  ;(aiPipelineService as any).generateAnswer = async () => 'x'  // Ganti aiPipelineService.generateAnswer dengan versi palsu (mock)
  // STATUS UAT-051: notice_period 0 sekarang jawaban sah ("Immediately"); yang kosong adalah null.
  const zero = await buildApprovalAnswers({ settings: { ...base, desired_salary: 0, notice_period: null }, profile: { email: 'a@b.test' }, job })
  for (const part of ['Ekspektasi gaji', 'notice period']) {  // Ulangi untuk tiap data uji
    const r = find(zero, part)  // Panggil find
    assert.equal(r.answer, '', part)  // Cek: r.answer sama dengan ''
    assert.equal(r.confidence, 0, part)  // Cek: r.confidence sama dengan 0
    assert.equal(r.needs_review, true, part)  // Cek: r.needs_review sama dengan true
  }

  const set = await buildApprovalAnswers({ settings: { ...base, desired_salary: 9000000, notice_period: 30 }, profile: { email: 'a@b.test' }, job })  // Panggil buildApprovalAnswers
  assert.equal(find(set, 'Ekspektasi gaji').answer, '9000000')  // Cek: find(set, 'Ekspektasi gaji').answer sama dengan '9000000'
  assert.equal(find(set, 'notice period').answer, '30')  // Cek: find(set, 'notice period').answer sama dengan '30'
})
