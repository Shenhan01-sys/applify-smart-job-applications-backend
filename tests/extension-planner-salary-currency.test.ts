// Berkas tes ini menguji: services/salary-currency.js (dengan pembantu tes helpers/plannerHarness.ts). Isinya 5 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: planner dijalankan lewat pembantu runPlanner dengan balasan model AI yang ditentukan tes.
// Jalankan: npx tsx --test tests/extension-planner-salary-currency.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { salaryFieldCurrencies, salaryTokenAllowedForField, savedSalaryCurrency } from '../services/salary-currency.js'  // Impor salaryFieldCurrencies, salaryTokenAllowedForField, savedS... dari ../services/salary-currency.js
import { runPlanner } from './helpers/plannerHarness.ts'  // Impor runPlanner dari ./helpers/plannerHarness.ts

/**
 * `{{expected_salary}}` hanya angka tanpa mata uang. Kolom gaji diisi hanya bila mata uang kolom sama dengan mata uang
 * gaji tersimpan (rupiah); kolom tanpa mata uang ditanyakan kecuali gaji tersimpan punya mata uang eksplisit.
 */

// Skenario uji: savedSalaryCurrency: tanpa kolom mata uang = IDR tersirat; kolom eksplisit dipakai
test('savedSalaryCurrency: tanpa kolom mata uang = IDR tersirat; kolom eksplisit dipakai', () => {
  assert.deepEqual(savedSalaryCurrency({ desired_salary: 9000000 }), { code: 'idr', explicit: false })
  assert.deepEqual(savedSalaryCurrency(null), { code: 'idr', explicit: false })  // Cek: savedSalaryCurrency(null) berisi sama persis dengan { code: 'idr', explicit: false }
  assert.deepEqual(savedSalaryCurrency({ desired_salary: 3000, desired_salary_currency: 'USD' }), { code: 'usd', explicit: true })
  assert.deepEqual(savedSalaryCurrency({ salary_currency: 'sgd' }), { code: 'sgd', explicit: true })
  assert.deepEqual(savedSalaryCurrency({ salary_currency: 'dolar' }), { code: 'idr', explicit: false }, 'bukan kode ISO tiga huruf')  // Cek: bukan kode ISO tiga huruf
})

// Skenario uji: salaryFieldCurrencies: label, placeholder, bantuan, dan pilihan
test('salaryFieldCurrencies: label, placeholder, bantuan, dan pilihan', () => {
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary (IDR)' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Ekspektasi gaji', placeholder: 'Rp' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Gaji dalam rupiah' })], ['idr'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary', placeholder: '$ per year' })], ['usd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary (SGD)' })], ['sgd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary', options: ['USD', 'IDR'] })].sort(), ['idr', 'usd'])
  assert.deepEqual([...salaryFieldCurrencies({ label: 'Expected salary' })], [])  // Cek: [...salaryFieldCurrencies({ label: 'Expected salary' })] berisi sama persis dengan []
})

// Skenario uji: salaryTokenAllowedForField: sama = boleh, beda atau campur = tidak, tanpa mata uang = hanya bila tersimpan eksplisit
test('salaryTokenAllowedForField: sama = boleh, beda atau campur = tidak, tanpa mata uang = hanya bila tersimpan eksplisit', () => {
  const idr = { desired_salary: 9000000 }
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, idr), true)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, idr) sama dengan true
  assert.equal(salaryTokenAllowedForField({ label: 'Gaji yang diharapkan', placeholder: 'Rp' }, idr), true)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (USD)' }, idr), false)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary (USD)' }, idr) sama dengan false
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary', placeholder: '$' }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (SGD)' }, idr), false)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary (SGD)' }, idr) sama dengan false
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary', options: ['USD', 'IDR'] }, idr), false)
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary' }, idr), false)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary' }, idr) sama dengan false
  const usd = { desired_salary: 3000, desired_salary_currency: 'USD' }
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary' }, usd), true)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary' }, usd) sama dengan true
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary ($)' }, usd), true)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary ($)' }, usd) sama dengan true
  assert.equal(salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, usd), false)  // Cek: salaryTokenAllowedForField({ label: 'Expected salary (IDR)' }, usd) sama dengan false
})

const ai = (controlId: string) => ({ actions: [{ controlId, value: '{{expected_salary}}' }] })  // Pembantu tes: fungsi ai
const salaryField = (label: string, extra: Record<string, unknown> = {}) => ({ controlId: 'sal', kind: 'text', label, required: true, ...extra })  // Pembantu tes: fungsi salaryField

// Skenario uji: planner: kolom gaji bermata uang rupiah terisi; USD, SGD, dan tanpa mata uang ditanyakan
test('planner: kolom gaji bermata uang rupiah terisi; USD, SGD, dan tanpa mata uang ditanyakan', async () => {
  const run = (field: Record<string, unknown>, settings: Record<string, unknown> = { desired_salary: 9000000 }) =>  // Pembantu tes: fungsi run
    runPlanner({ settings, controls: [field], ai: ai('sal') })

  const idr = await run(salaryField('Expected salary (IDR)'))  // Panggil run
  assert.equal(idr.byId.sal.value, '9000000')  // Cek: idr.byId.sal.value sama dengan '9000000'
  const rp = await run(salaryField('Ekspektasi gaji', { placeholder: 'Rp' }))  // Panggil run
  assert.equal(rp.byId.sal.value, '9000000')  // Cek: rp.byId.sal.value sama dengan '9000000'

  for (const [label, extra] of [
    ['Expected salary (USD)', {}],
    ['Expected salary', { placeholder: '$' }],
    ['Expected salary (SGD)', {}],
    ['Expected annual salary', {}],
  ] as const) {
    const r = await run(salaryField(label, extra))  // Panggil run
    assert.equal(r.byId.sal, undefined, label)  // Cek: r.byId.sal sama dengan undefined
    assert.ok(r.asked.includes(label), `${label} ditanyakan: ${JSON.stringify(r.asked)}`)  // Cek: r.asked.includes(label) bernilai benar
  }
})

// Skenario uji: planner: gaji tersimpan dengan mata uang eksplisit mengisi kolom tanpa mata uang dan kolom bermata uang sama
test('planner: gaji tersimpan dengan mata uang eksplisit mengisi kolom tanpa mata uang dan kolom bermata uang sama', async () => {
  const settings = { desired_salary: 3000, desired_salary_currency: 'USD' }
  const plain = await runPlanner({ settings, controls: [salaryField('Expected salary')], ai: ai('sal') })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(plain.byId.sal.value, '3000')  // Cek: plain.byId.sal.value sama dengan '3000'
  const dollar = await runPlanner({ settings, controls: [salaryField('Expected salary ($)')], ai: ai('sal') })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(dollar.byId.sal.value, '3000')  // Cek: dollar.byId.sal.value sama dengan '3000'
  const rupiah = await runPlanner({ settings, controls: [salaryField('Expected salary (IDR)')], ai: ai('sal') })  // Jalankan planner dengan kontrol formulir uji
  assert.equal(rupiah.byId.sal, undefined)  // Cek: rupiah.byId.sal sama dengan undefined
})
