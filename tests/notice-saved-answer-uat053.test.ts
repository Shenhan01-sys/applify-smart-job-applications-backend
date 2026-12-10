// Tes unit untuk services/notice-saved-answer: menyesuaikan jawaban tersimpan "masa pemberitahuan" ke bentuk kolom formulir (teks, angka, radio).
// Jenis: unit dengan fixture JSON dari bentuk kontrol formulir portal asli (Dealls, JobStreet, Lever). Fixture tidak diubah. Jalankan: npx tsx --test dengan nama file tes ini.
// Padanan Laravel: tes transformer jawaban formulir dengan data provider; fixture JSON seperti file di tests/Fixtures.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // baca file fixture JSON dari disk
import { adaptSavedNoticeAnswer, savedNoticeDays, type SavedNoticeControl } from '../services/notice-saved-answer.js'  // savedNoticeDays: ubah jawaban tersimpan jadi jumlah hari; adaptSavedNoticeAnswer: pilih isi yang cocok untuk kontrol itu

// STATUS UAT-053: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/notice-saved-answer-uat053.test.ts) | E2E BELUM
//
// UAT-053 dibuka lagi (E2E 3 Des 2026 gagal): aturan `notice_period` 0 dan "0" untuk "berapa lama" hanya bekerja bila Pengaturan terisi.
// Pengguna yang menjawab di kartu persetujuan (responden UAT) hanya punya jawaban tersimpan, dan dua bentuk asli dari produksi gagal:
//   - Dealls teks "Berapa lama masa pemberitahuan (notice period) ...": jawaban tersimpan "Bisa segera" ditolak portal (hanya angka).
//   - Dealls ESB radio "How long is your notice period?": "Bisa segera" tidak cocok dengan pilihan, sehingga ditanyakan lagi.

const PROD = JSON.parse(readFileSync(new URL('./fixtures/uat053-dealls-artra-notice-period.json', import.meta.url), 'utf8'))  // fixture: kontrol notice period Dealls hasil rekaman produksi
const NOTICE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))  // fixture: kontrol radio ESB, JobStreet, dan teks Lever
const dealls = PROD.notice as SavedNoticeControl & { label: string }  // kontrol teks Dealls
const esb = NOTICE.notice.esbRadio as SavedNoticeControl & { groupLabel: string }  // kontrol radio ESB
const jobstreet = NOTICE.notice.jobstreetRadio as SavedNoticeControl & { groupLabel: string }
const lever = NOTICE.notice.leverText as SavedNoticeControl & { label: string }
const DEALLS_LABEL = dealls.label  // label pertanyaan Dealls
const ESB_LABEL = esb.groupLabel
const never = () => false  // pencocok palsu yang tidak pernah cocok (memaksa jalur padanan hari)
const matchStrict = (options: string[]) => (saved: string) => options.some((o) => o.toLowerCase() === saved.trim().toLowerCase())  // pencocok ketat: pilihan harus sama persis (tanpa huruf besar kecil)

// Perilaku: kata "langsung" dibaca 0 hari, bilangan dengan satuan dibaca hari, bentuk lain dibaca null (tidak menebak).
test('savedNoticeDays: kata "langsung" dibaca 0, bilangan dengan satuan dibaca hari, bentuk lain tidak dibaca', () => {
  for (const a of ['Bisa segera', 'bisa segera.', 'Immediately', 'immediate', 'ASAP', 'As soon as possible', 'Segera', 'Langsung', 'Can join immediately', 'Siap segera', 'No notice', 'Tanpa notice', '0', '00']) {
    assert.equal(savedNoticeDays(a), 0, a)
  }
  assert.equal(savedNoticeDays('2 weeks'), 14)  // 2 minggu = 14 hari
  assert.equal(savedNoticeDays('1 bulan'), 30)  // 1 bulan = 30 hari
  assert.equal(savedNoticeDays('30 days'), 30)
  assert.equal(savedNoticeDays('45 hari'), 45)
  assert.equal(savedNoticeDays('1.5 months'), 45)  // 1,5 bulan = 45 hari
  for (const a of ['', '   ', 'Less than 1 month', '< 1 Month', '1-3 months', '30', 'Tidak bisa segera', 'Not immediately', 'Tergantung kontrak', 'After my current contract ends']) {  // kosong, rentang, angka polos, atau kalimat: null
    assert.equal(savedNoticeDays(a), null, a)
  }
})

// Perilaku (kasus asli Dealls): "Bisa segera" di kolom teks dijawab "0".
test('kasus asli Dealls: "Bisa segera" di kolom teks "Berapa lama masa pemberitahuan" dijawab "0"', () => {
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Bisa segera', never), '0')  // Bisa segera menjadi "0"
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Immediately', never), '0')
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Langsung', never), '0')
})

// Perilaku (kasus asli Dealls ESB): radio memetakan "Bisa segera" ke "Can join ASAP", dua minggu ke "< 1 Month".
test('kasus asli Dealls ESB: radio "How long is your notice period?" memetakan "Bisa segera" ke "Can join ASAP"', () => {
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Bisa segera', matchStrict(esb.options)), 'Can join ASAP')  // pilihan radio yang cocok
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Immediately', never), 'Can join ASAP')
  // Hari positif memilih pilihan yang memuatnya.
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, '2 weeks', never), '< 1 Month')  // 2 minggu = kurang dari sebulan
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, '1 bulan', never), '1 Month')  // 1 bulan = 1 Month
})

// Perilaku: jawaban tersimpan yang sudah cocok dengan pilihan dibiarkan (undefined = tidak diubah).
test('radio yang jawaban tersimpannya sudah cocok dengan pilihan dibiarkan (JobStreet "Less than 1 month")', () => {
  assert.equal(adaptSavedNoticeAnswer(jobstreet, jobstreet.groupLabel, 'Less than 1 month', matchStrict(jobstreet.options)), undefined)  // sudah cocok persis
  // Tidak cocok dan tidak terbaca ("Tergantung kontrak"): perilaku lama (tanpa padanan, jadi ditanyakan), bukan tebakan.
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Tergantung kontrak', never), undefined)  // jawaban tidak terbaca: tidak diubah
})

// Perilaku: radio "None, I'm ready to go now" (JobStreet) dipilih untuk "Immediately".
test('radio "None, I\'m ready to go now" (JobStreet) dipilih untuk "Immediately" yang tidak cocok persis', () => {
  assert.equal(adaptSavedNoticeAnswer(jobstreet, jobstreet.groupLabel, 'Immediately', never), "None, I'm ready to go now")
})

// Perilaku: teks bebas "kapan bisa mulai" atau jawaban kata-kata pengguna dibiarkan.
test('teks bebas "kapan bisa mulai" atau jawaban kata-kata pengguna dibiarkan apa adanya', () => {
  assert.equal(adaptSavedNoticeAnswer(lever, lever.label, 'Immediately', never), undefined, 'Lever: "Immediately" sudah benar')  // Lever menanyakan tanggal mulai: tidak diubah
  assert.equal(adaptSavedNoticeAnswer(lever, lever.label, 'Bisa segera', never), undefined)
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, '2 weeks', never), undefined, 'jawaban positif di teks bebas dibiarkan, tidak ditebak')  // jawaban positif di kolom teks: tidak diubah
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Tergantung kontrak', never), undefined)
})

// Perilaku: kolom berangka (type number, spinbutton, inputmode numeric) hanya menerima angka; jawaban tak terbaca menjadi null.
test('kolom berangka (type number, spinbutton, inputmode numeric): hanya angka; jawaban tidak terbaca menjadi pertanyaan', () => {
  const numeric = { ...dealls, inputType: 'number' } as SavedNoticeControl  // kontrol dengan inputType number
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', 'Immediately', never), '0')  // Immediately jadi "0"
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', '15', never), undefined, 'angka polos sudah muat')  // angka polos sudah benar: tidak diubah
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', 'Tergantung kontrak', never), null)  // tidak terbaca: null (kosongkan)
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, role: 'spinbutton' } as SavedNoticeControl, 'Notice period', 'Segera', never), '0')  // role spinbutton juga dianggap berangka
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, inputMode: 'numeric' } as SavedNoticeControl, 'Notice period', 'Segera', never), '0')  // inputMode numeric juga
  // Satuan di label: jawaban dalam satuan itu.
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period (weeks)', '2 weeks', never), '2')  // satuan minggu: 2 minggu jadi "2"
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period (days)', '1 month', never), '30')  // satuan hari: 1 bulan jadi "30"
})

// Perilaku: bukan pertanyaan masa pemberitahuan, atau kotak centang: aturan tidak berlaku.
test('bukan pertanyaan masa pemberitahuan atau kotak centang: tidak berlaku', () => {
  assert.equal(adaptSavedNoticeAnswer(dealls, 'When is your earliest start date?', 'Bisa segera', never), undefined)  // pertanyaan tanggal mulai: tidak berlaku
  assert.equal(adaptSavedNoticeAnswer(dealls, 'I agree to the privacy notice', 'Bisa segera', never), undefined)  // persetujuan privasi: tidak berlaku
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, kind: 'checkbox' } as SavedNoticeControl, DEALLS_LABEL, 'Bisa segera', never), undefined)  // checkbox: tidak berlaku
})
