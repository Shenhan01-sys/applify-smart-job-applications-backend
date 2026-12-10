// Tes unit untuk services/notice-period (noticePeriodAnswer, asksNoticeLength, isNoticePeriodQuestion) dan form-autofill.service.ts.
// Jenis: unit murni, tanpa jaringan. Jalankan: npx tsx --test dengan nama file tes ini.
// Latar: pertanyaan masa pemberitahuan (notice period) ada dua jenis: "berapa lama" (jawab angka) dan "kapan bisa mulai" (jawab Immediately).
// Padanan Laravel: tes helper penjawab formulir dengan data provider berisi banyak label pertanyaan.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { asksNoticeLength, isNoticePeriodQuestion, noticePeriodAnswer } from '../services/notice-period.js'  // pembuat jawaban notice period dan dua pendeteksi jenis pertanyaan
import { formAutofillService } from '../services/form-autofill.service.js'  // layanan isi formulir di server

// STATUS UAT-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/notice-period-numeric-uat053.test.ts) | E2E BELUM
//
// UAT-053 (dibuka lagi, Dealls PT Artra Intra Teknologi, 3 Des 2026): kolom "Berapa lama masa pemberitahuan (notice period) Anda di
// perusahaan saat ini?" bertipe teks tetapi hanya menerima angka. Dengan notice_period 0 jawaban "Bisa segera" ditolak ("Please input in
// numbers/decimals only."; log ekstensi `applify_c_1 set field_error unverified`). Pertanyaan "berapa lama" dijawab "0"; pertanyaan
// "kapan bisa mulai" atau ketersediaan tetap "Immediately". Hari positif dan pilihan select/radio tidak berubah.

const REAL_LABEL = 'Berapa lama masa pemberitahuan (notice period) Anda di perusahaan saat ini?'  // label asli dari satu portal lowongan

// Perilaku: pertanyaan "berapa lama" dengan 0 hari dijawab "0" di kolom teks atau textarea.
test('UAT-053: pertanyaan "berapa lama" dengan 0 hari dijawab "0" di kolom teks, label asli Dealls', () => {
  assert.deepEqual(noticePeriodAnswer(REAL_LABEL.toLowerCase(), 0, { type: 'text', phraseWhenUnitless: true }), { value: '0', confidence: 0.9 })  // label asli, huruf kecil, mode frasa tanpa satuan
  for (const label of [  // tujuh variasi label bahasa Inggris dan Indonesia
    'How long is your notice period?',
    'How much notice are you required to give your current employer?',
    'Length of notice period',
    'What is the length of your notice?',
    'Berapa lama notice period Anda?',
    'Durasi masa pemberitahuan',
    'How many days is your notice period?',
  ]) {
    assert.equal(noticePeriodAnswer(label, 0, { type: 'text' }).value, '0', label)  // kolom teks: jawaban "0"
    assert.equal(noticePeriodAnswer(label, 0, { type: 'textarea' }).value, '0', label)  // textarea: jawaban "0"
  }
})

// Perilaku: pertanyaan "kapan bisa mulai" atau label polos "Notice period" tetap dijawab Immediately.
test('UAT-053: pertanyaan kapan bisa mulai atau ketersediaan tetap "Immediately"; label polos tidak berubah', () => {
  for (const label of [  // label ketersediaan dan label polos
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
    assert.equal(noticePeriodAnswer(label, 0, { type: 'text' }).value, 'Immediately', label)  // jawabannya Immediately
  }
})

// Perilaku: asksNoticeLength membedakan pertanyaan durasi dari pertanyaan lain; isNoticePeriodQuestion mengenali pertanyaan notice period.
test('UAT-053: asksNoticeLength dan isNoticePeriodQuestion', () => {
  assert.equal(asksNoticeLength(REAL_LABEL), true)  // label asli: menanyakan durasi
  assert.equal(asksNoticeLength('When can you start?'), false)  // "When can you start?" bukan durasi
  assert.equal(asksNoticeLength('How long have you been working in Financial Services Industry?'), true, 'tidak menilai konsep: hanya bentuk "berapa lama"')
  assert.equal(isNoticePeriodQuestion('How long have you been working in Financial Services Industry?'), false)  // "How long have you been working" bukan notice period
  assert.equal(isNoticePeriodQuestion('How much notice are you required to give your current employer?'), true)  // pertanyaan durasi pemberitahuan: ya
  assert.equal(isNoticePeriodQuestion('Please read the privacy notice'), false)  // "privacy notice" bukan notice period
})

// Perilaku: untuk hari positif, null, dan pilihan (radio/select), jawaban tidak berubah dari aturan sebelumnya.
test('UAT-053: hari positif, null, dan pilihan tidak berubah', () => {
  // Hari positif memakai aturan satuan yang sudah ada.
  assert.equal(noticePeriodAnswer(REAL_LABEL.toLowerCase(), 30, { type: 'text', phraseWhenUnitless: true }).value, '30 hari')  // 30 hari dengan frasa: teks berformat
  assert.equal(noticePeriodAnswer('how long is your notice period?', 30, { type: 'text', phraseWhenUnitless: true }).value, '30 days')
  assert.equal(noticePeriodAnswer('how long is your notice period?', 30, { type: 'text' }).value, '30')  // 30 hari tanpa frasa: "30"
  assert.equal(noticePeriodAnswer('Notice period in months', 60, { type: 'text' }).value, '2')  // 60 hari dalam bulan: "2"
  // Belum diisi: kosong.
  assert.deepEqual(noticePeriodAnswer('How long is your notice period?', null, { type: 'text' }), { value: '', confidence: 0 })  // null: tidak ada nilai
  // Select dan radio: padanan "langsung" lewat option-match, bukan "0".
  const options = ['< 1 Month', '1 Month', '> 1 Month', 'Can join ASAP']  // pilihan radio contoh
  assert.equal(noticePeriodAnswer('How long is your notice period?', 0, { type: 'radio', options }).value, 'Can join ASAP')  // 0 hari memilih pilihan terdekat pada radio
  assert.equal(noticePeriodAnswer('How long is your notice period?', 0, { type: 'select', options: ['15 days', '30 days'] }).value, '')
})

// Perilaku: kartu persetujuan dan pengisi formulir server mengikuti aturan yang sama.
test('UAT-053: kartu persetujuan dan isian formulir server mengikuti aturan yang sama', async () => {
  const fill = (label: string, type = 'text') =>  // pembantu: isi satu field dengan label tertentu
    formAutofillService.fillField({ type, label } as any, { jobTitle: 'T', company: 'C', jobDescription: '', userSettings: { notice_period: 0 }, userProfile: {} } as any)
  assert.equal((await fill('How long is your notice period?')).value, '0')  // "berapa lama": "0"
  assert.equal((await fill('Notice period')).value, 'Immediately')  // label polos: Immediately
  assert.equal((await fill('Availability to start')).value, 'Immediately')  // ketersediaan: Immediately
})
