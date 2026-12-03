import test from 'node:test'
import assert from 'node:assert/strict'
import { asksNoticeLength, isNoticePeriodQuestion, noticePeriodAnswer } from '../services/notice-period.js'
import { formAutofillService } from '../services/form-autofill.service.js'

// STATUS UAT-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-numeric-uat053.test.ts) | E2E BELUM
//
// UAT-053 (dibuka lagi, Dealls PT Artra Intra Teknologi, 3 Des 2026): kolom "Berapa lama masa pemberitahuan (notice period) Anda di
// perusahaan saat ini?" bertipe teks tetapi hanya menerima angka. Dengan notice_period 0 jawaban "Bisa segera" ditolak ("Please input in
// numbers/decimals only."; log ekstensi `applify_c_1 set field_error unverified`). Pertanyaan "berapa lama" dijawab "0"; pertanyaan
// "kapan bisa mulai" atau ketersediaan tetap "Immediately". Hari positif dan pilihan select/radio tidak berubah.

const REAL_LABEL = 'Berapa lama masa pemberitahuan (notice period) Anda di perusahaan saat ini?'

test('UAT-053: pertanyaan "berapa lama" dengan 0 hari dijawab "0" di kolom teks, label asli Dealls', () => {
  assert.deepEqual(noticePeriodAnswer(REAL_LABEL.toLowerCase(), 0, { type: 'text', phraseWhenUnitless: true }), { value: '0', confidence: 0.9 })
  for (const label of [
    'How long is your notice period?',
    'How much notice are you required to give your current employer?',
    'Length of notice period',
    'What is the length of your notice?',
    'Berapa lama notice period Anda?',
    'Durasi masa pemberitahuan',
    'How many days is your notice period?',
  ]) {
    assert.equal(noticePeriodAnswer(label, 0, { type: 'text' }).value, '0', label)
    assert.equal(noticePeriodAnswer(label, 0, { type: 'textarea' }).value, '0', label)
  }
})

test('UAT-053: pertanyaan kapan bisa mulai atau ketersediaan tetap "Immediately"; label polos tidak berubah', () => {
  for (const label of [
    'When can you start working (notice period)?',
    'Kapan Anda bisa mulai bekerja? (masa pemberitahuan)',
    'Availability to start',
    'What is your earliest start date?',
    'Ketersediaan mulai bekerja',
    'Notice period',
    'What is your notice period?',
    'Masa pemberitahuan',
    // Menyebut keduanya: dianggap pertanyaan kapan, bukan berapa lama.
    'How long is your notice period, and when can you start?',
  ]) {
    assert.equal(noticePeriodAnswer(label, 0, { type: 'text' }).value, 'Immediately', label)
  }
})

test('UAT-053: asksNoticeLength dan isNoticePeriodQuestion', () => {
  assert.equal(asksNoticeLength(REAL_LABEL), true)
  assert.equal(asksNoticeLength('When can you start?'), false)
  assert.equal(asksNoticeLength('How long have you been working in Financial Services Industry?'), true, 'tidak menilai konsep: hanya bentuk "berapa lama"')
  assert.equal(isNoticePeriodQuestion('How long have you been working in Financial Services Industry?'), false)
  assert.equal(isNoticePeriodQuestion('How much notice are you required to give your current employer?'), true)
  assert.equal(isNoticePeriodQuestion('Please read the privacy notice'), false)
})

test('UAT-053: hari positif, null, dan pilihan tidak berubah', () => {
  // Hari positif memakai aturan satuan yang sudah ada.
  assert.equal(noticePeriodAnswer(REAL_LABEL.toLowerCase(), 30, { type: 'text', phraseWhenUnitless: true }).value, '30 hari')
  assert.equal(noticePeriodAnswer('how long is your notice period?', 30, { type: 'text', phraseWhenUnitless: true }).value, '30 days')
  assert.equal(noticePeriodAnswer('how long is your notice period?', 30, { type: 'text' }).value, '30')
  assert.equal(noticePeriodAnswer('Notice period in months', 60, { type: 'text' }).value, '2')
  // Belum diisi: kosong.
  assert.deepEqual(noticePeriodAnswer('How long is your notice period?', null, { type: 'text' }), { value: '', confidence: 0 })
  // Select dan radio: padanan "langsung" lewat option-match, bukan "0".
  const options = ['< 1 Month', '1 Month', '> 1 Month', 'Can join ASAP']
  assert.equal(noticePeriodAnswer('How long is your notice period?', 0, { type: 'radio', options }).value, 'Can join ASAP')
  assert.equal(noticePeriodAnswer('How long is your notice period?', 0, { type: 'select', options: ['15 days', '30 days'] }).value, '')
})

test('UAT-053: kartu persetujuan dan isian formulir server mengikuti aturan yang sama', async () => {
  const fill = (label: string, type = 'text') =>
    formAutofillService.fillField({ type, label } as any, { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: { notice_period: 0 }, userProfile: {} } as any)
  assert.equal((await fill('How long is your notice period?')).value, '0')
  assert.equal((await fill('Notice period')).value, 'Immediately')
  assert.equal((await fill('Availability to start')).value, 'Immediately')
})
