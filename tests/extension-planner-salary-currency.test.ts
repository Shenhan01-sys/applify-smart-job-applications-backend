import test from 'node:test'
import assert from 'node:assert/strict'
import { salaryFieldCurrencies, salaryTokenAllowedForField, savedSalaryCurrency } from '../services/salary-currency.js'
import { runPlanner } from './helpers/plannerHarness.ts'

/**
 * `{{expected_salary}}` hanya angka tanpa mata uang. Kolom gaji diisi hanya bila mata uang kolom sama dengan mata uang
 * gaji tersimpan (rupiah); kolom tanpa mata uang ditanyakan kecuali gaji tersimpan punya mata uang eksplisit.
 */

test('savedSalaryCurrency: tanpa kolom mata uang = IDR tersirat; kolom eksplisit dipakai', () => {
  assert.deepEqual(savedSalaryCurrency({ desired_salary: 9000000 }), { code: 'idr', explicit: false })
  assert.deepEqual(savedSalaryCurrency(null), { code: 'idr', explicit: false })
  assert.deepEqual(savedSalaryCurrency({ desired_salary: 3000, desired_salary_currency: 'USD' }), { code: 'usd', explicit: true })
  assert.deepEqual(savedSalaryCurrency({ salary_currency: 'sgd' }), { code: 'sgd', explicit: true })
  assert.deepEqual(savedSalaryCurrency({ salary_currency: 'dolar' }), { code: 'idr', explicit: false }, 'bukan kode ISO tiga huruf')
})

test('salaryFieldCurrencies: label, placeholder, bantuan, dan pilihan', () => {
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary (IDR)' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Ekspektasi gaji', placeholder: 'Rp' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Gaji dalam rupiah' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary', placeholder: '$ per year' })], ['usd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary (SGD)' })], ['sgd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary', options: ['USD', 'IDR'] })].sort(), ['idr', 'usd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary' })], [])
})

test('salaryTokenAllowedForField: sama = boleh, beda atau campur = tidak, tanpa mata uang = hanya bila tersimpan eksplisit', () => {
  const idr = { desired_salary: 9000000 }
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, idr), true)
  assert.equal(salaryTokenAllowedForField({ label: 'Gaji yang diharapkan', placeholder: 'Rp' }, idr), true)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (USD)' }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary', placeholder: '$' }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (SGD)' }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary', options: ['USD', 'IDR'] }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary' }, idr), false)
  const usd = { desired_salary: 3000, desired_salary_currency: 'USD' }
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary' }, usd), true)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary ($)' }, usd), true)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, usd), false)
})

const ai = (controlId: string) => ({ actions: [{ controlId, value: '{{expected_salary}}' }] })
const salaryField = (label: string, extra: Record<string, unknown> = {}) => ({ controlId: 'sal', kind: 'text', label, required: true, ...extra })

test('planner: kolom gaji bermata uang rupiah terisi; USD, SGD, dan tanpa mata uang ditanyakan', async () => {
  const run = (field: Record<string, unknown>, settings: Record<string, unknown> = { desired_salary: 9000000 }) =>
    runPlanner({ settings, controls: [field], ai: ai('sal') })

  const idr = await run(salaryField('Expected salary (IDR)'))
  assert.equal(idr.byId.sal.value, '9000000')
  const rp = await run(salaryField('Ekspektasi gaji', { placeholder: 'Rp' }))
  assert.equal(rp.byId.sal.value, '9000000')

  for (const [label, extra] of [
    ['Expected salary (USD)', {}],
    ['Expected salary', { placeholder: '$' }],
    ['Expected salary (SGD)', {}],
    ['Expected annual salary', {}],
  ] as const) {
    const r = await run(salaryField(label, extra))
    assert.equal(r.byId.sal, undefined, label)
    assert.ok(r.asked.includes(label), `${label} ditanyakan: ${JSON.stringify(r.asked)}`)
  }
})

test('planner: gaji tersimpan dengan mata uang eksplisit mengisi kolom tanpa mata uang dan kolom bermata uang sama', async () => {
  const settings = { desired_salary: 3000, desired_salary_currency: 'USD' }
  const plain = await runPlanner({ settings, controls: [salaryField('Expected salary')], ai: ai('sal') })
  assert.equal(plain.byId.sal.value, '3000')
  const dollar = await runPlanner({ settings, controls: [salaryField('Expected salary ($)')], ai: ai('sal') })
  assert.equal(dollar.byId.sal.value, '3000')
  const rupiah = await runPlanner({ settings, controls: [salaryField('Expected salary (IDR)')], ai: ai('sal') })
  assert.equal(rupiah.byId.sal, undefined)
})
