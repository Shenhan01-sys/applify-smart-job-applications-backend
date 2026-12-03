import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { aiPipelineService } from '../services/ai-pipeline.service.ts'
import { formAutofillService, noticePeriodDays } from '../services/form-autofill.service.ts'
import { buildApprovalAnswers } from '../services/approval-answers.service.ts'
import { coerceNoticePeriod, sanitizeSettingsPatch } from '../services/automation-settings.ts'

/**
 * UAT-051 (3 Desember 2026): hint di /profile berbunyi "Isi 0 bila bisa langsung" untuk Masa pemberitahuan, tetapi
 * backend memperlakukan 0 sebagai kosong. Aturan baru: notice_period yang tersimpan 0 (bukan null dan bukan teks kosong)
 * berarti bisa mulai langsung. Kartu persetujuan menjawab "Immediately"; isian formulir teks bebas "Immediately",
 * isian berangka atau bersatuan "0". Gaji 0 tetap kosong.
 */

const blockAi = async () => {
  throw new Error('real AI call blocked in tests')
}
;(aiPipelineService as any).generateAnswer = blockAi
afterEach(() => {
  ;(aiPipelineService as any).generateAnswer = blockAi
})

const ctx = (userSettings: Record<string, unknown>) => ({ jobTitle: 'T', company: 'C', jobDescription: '', userSettings, userProfile: {} }) as any
const fill = (field: Record<string, unknown>, settings: Record<string, unknown>) =>
  formAutofillService.fillField({ type: 'text', ...field } as any, ctx(settings))

test('noticePeriodDays: 0 sah; kosong, null, teks kosong, bukan angka, negatif, bukan string atau angka = null', () => {
  assert.equal(noticePeriodDays(0), 0)
  assert.equal(noticePeriodDays('0'), 0)
  assert.equal(noticePeriodDays(' 0 '), 0)
  assert.equal(noticePeriodDays(30), 30)
  assert.equal(noticePeriodDays('14'), 14)
  for (const v of [null, undefined, '', '  ', 'abc', -1, '-5', Number.NaN, Infinity, true, false, [], {}]) {
    assert.equal(noticePeriodDays(v), null, String(v))
  }
})

test('isian teks bebas: notice_period 0 dijawab "Immediately" dengan keyakinan tinggi dan tanpa tanda cek', async () => {
  // "Notice period" lewat jalur fakta pribadi, "Availability to start" lewat aturan label; keduanya memakai satu fungsi.
  for (const label of ['Notice period', 'What is your notice period?', 'Masa pemberitahuan', 'Availability to start']) {
    for (const type of ['text', 'textarea']) {
      const res = await fill({ label, type }, { notice_period: 0 })
      assert.equal(res.value, 'Immediately', `${label} (${type})`)
      assert.equal(res.confidence, 0.9, `${label} (${type})`)
      assert.equal(res.source, 'rule', `${label} (${type})`)
      assert.equal(res.needsReview, false, `${label} (${type})`)
    }
  }
})

test('isian berangka atau bersatuan: notice_period 0 dijawab "0"', async () => {
  for (const label of ['Notice period (days)', 'Notice period in weeks', 'Notice period in months', 'Masa pemberitahuan (hari)', 'Notice period - number of days']) {
    const res = await fill({ label }, { notice_period: 0 })
    assert.equal(res.value, '0', label)
    assert.equal(res.confidence, 0.9, label)
    assert.equal(res.needsReview, false, label)
  }
  // Kolom bertipe angka: tanpa satuan di label pun jawabannya angka.
  const numeric = await fill({ label: 'Notice period', type: 'number' }, { notice_period: 0 })
  assert.equal(numeric.value, '0')
})

test('select atau radio: notice_period 0 memilih opsi yang padan, tanpa padanan dikosongkan dan pengguna ditanya', async () => {
  const immediate = await fill({ label: 'Notice period', type: 'select', options: ['Immediate', '15 days', '30 days', '60 days'] }, { notice_period: 0 })
  assert.equal(immediate.value, 'Immediate')
  assert.equal(immediate.confidence, 0.9)

  const segera = await fill({ label: 'Masa pemberitahuan', type: 'radio', options: ['Segera', '1 bulan', '2 bulan'] }, { notice_period: 0 })
  assert.equal(segera.value, 'Segera')

  const zeroDays = await fill({ label: 'Notice period', type: 'select', options: ['0 days', '15 days', '30 days'] }, { notice_period: 0 })
  assert.equal(zeroDays.value, '0 days')

  const none = await fill({ label: 'Notice period', type: 'select', options: ['15 days', '30 days', '60 days'] }, { notice_period: 0 })
  assert.equal(none.value, '')
  assert.equal(none.confidence, 0)
  assert.equal(none.needsReview, true)
})

test('notice_period null, kosong, atau tidak ada tetap kosong berkeyakinan 0; nilai positif tidak berubah', async () => {
  for (const settings of [{}, { notice_period: null }, { notice_period: '' }, { notice_period: Number.NaN }]) {
    for (const label of ['Notice period', 'Notice period (days)', 'Availability to start']) {
      const res = await fill({ label }, settings)
      assert.equal(res.value, '', `${label} ${JSON.stringify(settings)}`)
      assert.equal(res.confidence, 0, `${label} ${JSON.stringify(settings)}`)
    }
  }
  const days = await fill({ label: 'Notice period (days)' }, { notice_period: 30 })
  assert.deepEqual([days.value, days.confidence], ['30', 0.9])
  const months = await fill({ label: 'Notice period in months' }, { notice_period: 60 })
  assert.deepEqual([months.value, months.confidence], ['2', 0.9])
})

test('gaji 0 tetap kosong walau notice_period 0 dijawab', async () => {
  const salary = await fill({ label: 'Expected salary' }, { desired_salary: 0, notice_period: 0 })
  assert.equal(salary.value, '')
  assert.equal(salary.confidence, 0)
  const ctc = await fill({ label: 'Current CTC' }, { current_ctc: 0, notice_period: 0 })
  assert.equal(ctc.value, '')
  assert.equal(ctc.confidence, 0)
})

test('kartu persetujuan: notice_period 0 = "Immediately" (aturan, tinggi); null = kosong dan wajib dicek; gaji 0 tetap kosong', async () => {
  const job = { title: 'Backend Engineer', company: 'Contoh PT', description: 'Bangun API.' }
  const base = {
    first_name: 'Budi', last_name: 'Uji', phone_number: '+628111111111', current_city: 'Yogyakarta',
    years_of_experience: '3', require_visa: 'no', linkedin_url: 'https://linkedin.example/in/budi',
  }
  const card = (rows: any[], part: string) => rows.find((r) => r.question.includes(part))
  ;(aiPipelineService as any).generateAnswer = async () => 'x'

  const immediate = await buildApprovalAnswers({ settings: { ...base, desired_salary: 0, notice_period: 0 }, profile: { email: 'a@b.test' }, job })
  const notice = card(immediate, 'notice period')
  assert.equal(notice.answer, 'Immediately')
  assert.equal(notice.source, 'rule')
  assert.ok(notice.confidence > 0.8, 'keyakinan tinggi')
  assert.equal(notice.needs_review, false)
  const salary = card(immediate, 'Ekspektasi gaji')
  assert.equal(salary.answer, '')
  assert.equal(salary.needs_review, true)

  const unset = await buildApprovalAnswers({ settings: { ...base, desired_salary: 9000000, notice_period: null }, profile: { email: 'a@b.test' }, job })
  const empty = card(unset, 'notice period')
  assert.equal(empty.answer, '')
  assert.equal(empty.confidence, 0)
  assert.equal(empty.needs_review, true)
  assert.equal(empty.source, 'default')
  assert.equal(card(unset, 'Ekspektasi gaji').answer, '9000000')
})

test('PUT /settings: coerceNoticePeriod menyimpan 0 sebagai 0; kosong, null, NaN, negatif, bukan angka menjadi null', () => {
  for (const v of [0, '0', ' 0 ', '0.0']) assert.equal(coerceNoticePeriod(v), 0, String(v))
  assert.equal(coerceNoticePeriod(14), 14)
  assert.equal(coerceNoticePeriod('30'), 30)
  for (const v of [null, undefined, '', '  ', 'abc', -1, '-3', Number.NaN, Infinity, {}, [], true]) {
    assert.equal(coerceNoticePeriod(v), null, String(v))
  }
})

test('sanitizeSettingsPatch: hanya notice_period yang menyimpan 0; gaji dan CTC 0 tetap null', () => {
  const patch = sanitizeSettingsPatch({ desired_salary: 0, current_ctc: 0, notice_period: 0 })
  assert.equal(patch.notice_period, 0)
  assert.equal(patch.desired_salary, null)
  assert.equal(patch.current_ctc, null)
  assert.equal(sanitizeSettingsPatch({ notice_period: null }).notice_period, null)
  assert.equal(sanitizeSettingsPatch({ notice_period: '' }).notice_period, null)
  assert.equal('notice_period' in sanitizeSettingsPatch({ first_name: 'A' }), false)
})
