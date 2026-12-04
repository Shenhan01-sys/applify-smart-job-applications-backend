import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { adaptSavedNoticeAnswer, savedNoticeDays, type SavedNoticeControl } from '../services/notice-saved-answer.js'

// STATUS UAT-053: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/notice-saved-answer-uat053.test.ts) | E2E BELUM
//
// UAT-053 dibuka lagi (E2E 3 Des 2026 gagal): aturan `notice_period` 0 dan "0" untuk "berapa lama" hanya bekerja bila Pengaturan terisi.
// Pengguna yang menjawab di kartu persetujuan (responden UAT) hanya punya jawaban tersimpan, dan dua bentuk asli dari produksi gagal:
//   - Dealls teks "Berapa lama masa pemberitahuan (notice period) ...": jawaban tersimpan "Bisa segera" ditolak portal (hanya angka).
//   - Dealls ESB radio "How long is your notice period?": "Bisa segera" tidak cocok dengan pilihan, sehingga ditanyakan lagi.

const PROD = JSON.parse(readFileSync(new URL('./fixtures/uat053-dealls-artra-notice-period.json', import.meta.url), 'utf8'))
const NOTICE = JSON.parse(readFileSync(new URL('./fixtures/uat029-030-saved-answers-production.json', import.meta.url), 'utf8'))
const dealls = PROD.notice as SavedNoticeControl & { label: string }
const esb = NOTICE.notice.esbRadio as SavedNoticeControl & { groupLabel: string }
const jobstreet = NOTICE.notice.jobstreetRadio as SavedNoticeControl & { groupLabel: string }
const lever = NOTICE.notice.leverText as SavedNoticeControl & { label: string }
const DEALLS_LABEL = dealls.label
const ESB_LABEL = esb.groupLabel
const never = () => false
const matchStrict = (options: string[]) => (saved: string) => options.some((o) => o.toLowerCase() === saved.trim().toLowerCase())

test('savedNoticeDays: kata "langsung" dibaca 0, bilangan dengan satuan dibaca hari, bentuk lain tidak dibaca', () => {
  for (const a of ['Bisa segera', 'bisa segera.', 'Immediately', 'immediate', 'ASAP', 'As soon as possible', 'Segera', 'Langsung', 'Can join immediately', 'Siap segera', 'No notice', 'Tanpa notice', '0', '00']) {
    assert.equal(savedNoticeDays(a), 0, a)
  }
  assert.equal(savedNoticeDays('2 weeks'), 14)
  assert.equal(savedNoticeDays('1 bulan'), 30)
  assert.equal(savedNoticeDays('30 days'), 30)
  assert.equal(savedNoticeDays('45 hari'), 45)
  assert.equal(savedNoticeDays('1.5 months'), 45)
  for (const a of ['', '   ', 'Less than 1 month', '< 1 Month', '1-3 months', '30', 'Tidak bisa segera', 'Not immediately', 'Tergantung kontrak', 'After my current contract ends']) {
    assert.equal(savedNoticeDays(a), null, a)
  }
})

test('kasus asli Dealls: "Bisa segera" di kolom teks "Berapa lama masa pemberitahuan" dijawab "0"', () => {
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Bisa segera', never), '0')
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Immediately', never), '0')
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Langsung', never), '0')
})

test('kasus asli Dealls ESB: radio "How long is your notice period?" memetakan "Bisa segera" ke "Can join ASAP"', () => {
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Bisa segera', matchStrict(esb.options)), 'Can join ASAP')
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Immediately', never), 'Can join ASAP')
  // Hari positif memilih pilihan yang memuatnya.
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, '2 weeks', never), '< 1 Month')
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, '1 bulan', never), '1 Month')
})

test('radio yang jawaban tersimpannya sudah cocok dengan pilihan dibiarkan (JobStreet "Less than 1 month")', () => {
  assert.equal(adaptSavedNoticeAnswer(jobstreet, jobstreet.groupLabel, 'Less than 1 month', matchStrict(jobstreet.options)), undefined)
  // Tidak cocok dan tidak terbaca ("Tergantung kontrak"): perilaku lama (tanpa padanan, jadi ditanyakan), bukan tebakan.
  assert.equal(adaptSavedNoticeAnswer(esb, ESB_LABEL, 'Tergantung kontrak', never), undefined)
})

test('radio "None, I\'m ready to go now" (JobStreet) dipilih untuk "Immediately" yang tidak cocok persis', () => {
  assert.equal(adaptSavedNoticeAnswer(jobstreet, jobstreet.groupLabel, 'Immediately', never), "None, I'm ready to go now")
})

test('teks bebas "kapan bisa mulai" atau jawaban kata-kata pengguna dibiarkan apa adanya', () => {
  assert.equal(adaptSavedNoticeAnswer(lever, lever.label, 'Immediately', never), undefined, 'Lever: "Immediately" sudah benar')
  assert.equal(adaptSavedNoticeAnswer(lever, lever.label, 'Bisa segera', never), undefined)
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, '2 weeks', never), undefined, 'jawaban positif di teks bebas dibiarkan, tidak ditebak')
  assert.equal(adaptSavedNoticeAnswer(dealls, DEALLS_LABEL, 'Tergantung kontrak', never), undefined)
})

test('kolom berangka (type number, spinbutton, inputmode numeric): hanya angka; jawaban tidak terbaca menjadi pertanyaan', () => {
  const numeric = { ...dealls, inputType: 'number' } as SavedNoticeControl
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', 'Immediately', never), '0')
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', '15', never), undefined, 'angka polos sudah muat')
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period', 'Tergantung kontrak', never), null)
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, role: 'spinbutton' } as SavedNoticeControl, 'Notice period', 'Segera', never), '0')
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, inputMode: 'numeric' } as SavedNoticeControl, 'Notice period', 'Segera', never), '0')
  // Satuan di label: jawaban dalam satuan itu.
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period (weeks)', '2 weeks', never), '2')
  assert.equal(adaptSavedNoticeAnswer(numeric, 'Notice period (days)', '1 month', never), '30')
})

test('bukan pertanyaan masa pemberitahuan atau kotak centang: tidak berlaku', () => {
  assert.equal(adaptSavedNoticeAnswer(dealls, 'When is your earliest start date?', 'Bisa segera', never), undefined)
  assert.equal(adaptSavedNoticeAnswer(dealls, 'I agree to the privacy notice', 'Bisa segera', never), undefined)
  assert.equal(adaptSavedNoticeAnswer({ ...dealls, kind: 'checkbox' } as SavedNoticeControl, DEALLS_LABEL, 'Bisa segera', never), undefined)
})
