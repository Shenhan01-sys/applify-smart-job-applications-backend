// Tes unit untuk services/salary (parseSalaryLabel, sanitizeSalary, periodFromMode, toDbSalary, salaryOfPosting): parsing gaji dari teks portal.
// Jenis: unit murni, tanpa jaringan; teks mengikuti bentuk nyata JobStreet, Glints, dan JSON-LD. Jalankan: npx tsx --test tests/salary.test.ts
// Padanan Laravel: tes helper parser string ke angka dengan data provider banyak format.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { parseSalaryLabel, periodFromMode, salaryOfPosting, sanitizeSalary, toDbSalary } from '../services/salary.ts'  // lima fungsi pengurai dan penormal gaji

/**
 * Parsing teks gaji portal dan normalisasi gaji terstruktur. Semua teks di bawah mengikuti bentuk yang dikirim
 * portal (JobStreet salaryLabel, Glints formatSalary, JSON-LD), tanpa jaringan.
 */

// Perilaku: label JobStreet dengan spasi tak terputus dan tanda hubung en dash terbaca sebagai rentang bulanan.
test('JobStreet: "Rp 9.000.000 – Rp 13.000.000 per month" dengan nbsp dan en dash', () => {
  assert.deepEqual(parseSalaryLabel('Rp 9.000.000 – Rp 13.000.000 per month'), {  // hasil: min, max, mata uang IDR, periode bulan
    min: 9_000_000, max: 13_000_000, currency: 'IDR', period: 'month',
  })
  assert.deepEqual(parseSalaryLabel('Rp 9.000.000 – Rp 13.000.000 per month'), {
    min: 9_000_000, max: 13_000_000, currency: 'IDR', period: 'month',
  })
})

// Perilaku: satu angka berarti min sama dengan max.
test('satu angka: min = max', () => {
  assert.deepEqual(parseSalaryLabel('Rp 5.000.000 per month'), { min: 5_000_000, max: 5_000_000, currency: 'IDR', period: 'month' })
})

// Perilaku: pengali Indonesia (jt, juta, rb) dan koma desimal dikenali.
test('pengali Indonesia: "Rp 5jt - 7jt", "5 - 7 juta", "Rp 6,5 jt", "Rp 500 rb"', () => {
  assert.deepEqual(parseSalaryLabel('Rp 5jt - 7jt'), { min: 5_000_000, max: 7_000_000, currency: 'IDR', period: 'month' })  // 5jt - 7jt
  assert.deepEqual(parseSalaryLabel('Rp 5 - 7 juta'), { min: 5_000_000, max: 7_000_000, currency: 'IDR', period: 'month' })
  assert.deepEqual(parseSalaryLabel('Rp 6,5 jt'), { min: 6_500_000, max: 6_500_000, currency: 'IDR', period: 'month' })  // 6,5 jt (koma desimal)
  assert.deepEqual(parseSalaryLabel('Rp 6.5 jt / bulan'), { min: 6_500_000, max: 6_500_000, currency: 'IDR', period: 'month' })
  assert.deepEqual(parseSalaryLabel('Rp 500 rb per hari'), { min: 500_000, max: 500_000, currency: 'IDR', period: 'day' })  // 500 rb per hari
})

// Perilaku: format Glints "IDR ... / monthly" dan "Rp9.000.000" tanpa spasi.
test('"IDR 8.000.000 - 12.000.000 / monthly" (format Glints) dan "Rp9.000.000"', () => {
  assert.deepEqual(parseSalaryLabel('IDR 8.000.000 - 12.000.000 / monthly'), { min: 8_000_000, max: 12_000_000, currency: 'IDR', period: 'month' })
  assert.deepEqual(parseSalaryLabel('Rp9.000.000'), { min: 9_000_000, max: 9_000_000, currency: 'IDR', period: 'month' })  // tanpa spasi
})

// Perilaku: dolar, per jam, dan periode ditebak dari besarnya angka.
test('dolar: "$80,000 – $100,000 per year", per jam, dan periode ditebak dari besarnya angka', () => {
  assert.deepEqual(parseSalaryLabel('$80,000 – $100,000 per year'), { min: 80_000, max: 100_000, currency: 'USD', period: 'year' })
  assert.deepEqual(parseSalaryLabel('US$25 - US$40 per hour'), { min: 25, max: 40, currency: 'USD', period: 'hour' })  // per jam
  assert.deepEqual(parseSalaryLabel('$25.50 per hour'), { min: 25.5, max: 25.5, currency: 'USD', period: 'hour' })
  assert.deepEqual(parseSalaryLabel('$120k'), { min: 120_000, max: 120_000, currency: 'USD', period: 'year' })  // 120k = 120.000 per tahun
  assert.equal(parseSalaryLabel('S$4,000 - S$5,500 per month')?.currency, 'SGD')  // S$ dikenali sebagai dolar Singapura
})

// Perilaku: min lebih besar dari max ditukar; angka tak wajar dan teks sampah menjadi null.
test('min > max ditukar; angka tak wajar dan teks sampah menghasilkan null', () => {
  assert.deepEqual(parseSalaryLabel('Rp 13.000.000 - Rp 9.000.000'), { min: 9_000_000, max: 13_000_000, currency: 'IDR', period: 'month' })  // urutan dibalik: ditukar
  for (const bad of ['', '   ', 'per hour', 'Gaji kompetitif', 'Negotiable', 'Rp 5', 'Rp 9.000.000.000.000', 'Rp 5.000 - Rp 99.000.000.000', '2026', null, undefined, 42]) {  // teks tanpa angka wajar: semua null
    assert.equal(parseSalaryLabel(bad as any), null, `harus null: ${String(bad)}`)
  }
  // rasio min:max di atas 50x hampir pasti salah baca
  assert.equal(parseSalaryLabel('Rp 100.000 - Rp 900.000.000'), null)  // rentang tak masuk akal: null
})

// Perilaku: angka tambahan seperti "13th month" tidak dibaca sebagai gaji.
test('angka tambahan seperti "13th month" tidak dibaca sebagai gaji', () => {
  assert.deepEqual(parseSalaryLabel('Rp 9.000.000 - 13.000.000 + 13th month'), { min: 9_000_000, max: 13_000_000, currency: 'IDR', period: 'month' })
})

// Perilaku: tanpa penanda mata uang ditolak, kecuali pengali Indonesia.
test('tanpa penanda mata uang ditolak, kecuali pengali Indonesia', () => {
  assert.equal(parseSalaryLabel('9.000.000 per month'), null)  // tanpa mata uang: null
  assert.equal(parseSalaryLabel('5 - 7 juta')?.currency, 'IDR')  // "juta" cukup menandakan IDR
})

// Perilaku: sanitizeSalary menganggap 0 kosong, mengisi sisi kosong dari sisi lain, dan menormalkan kode mata uang.
test('sanitizeSalary: nol dianggap kosong, sisi kosong diisi sisi lain, kode mata uang dinormalkan', () => {
  assert.deepEqual(sanitizeSalary({ min: 0, max: 5_000_000, currency: 'idr', period: 'month' }), { min: 5_000_000, max: 5_000_000, currency: 'IDR', period: 'month' })  // min 0 diisi dari max, "idr" jadi "IDR"
  assert.deepEqual(sanitizeSalary({ min: '3000000', max: null }), { min: 3_000_000, max: 3_000_000, currency: 'IDR', period: 'month' })  // teks angka dikonversi
  assert.equal(sanitizeSalary({ min: 0, max: 0 }), null)  // keduanya 0: null
  assert.equal(sanitizeSalary({ min: null, max: undefined }), null)
  assert.equal(sanitizeSalary({ min: 3, max: 4, currency: 'IDR', period: 'month' }), null)  // angka terlalu kecil untuk gaji IDR bulanan: null
})

// Perilaku: mode API Glints/JSON-LD dipetakan ke periode.
test('periodFromMode: mode API Glints/JSON-LD', () => {
  assert.equal(periodFromMode('MONTH'), 'month')  // MONTH jadi month
  assert.equal(periodFromMode('YEAR'), 'year')
  assert.equal(periodFromMode('Hour'), 'hour')
  assert.equal(periodFromMode('DAY'), 'day')
  assert.equal(periodFromMode('WEEK'), 'week')
  assert.equal(periodFromMode('weird'), null)  // mode tak dikenal: null
  assert.equal(periodFromMode(undefined), null)
})

// Perilaku: toDbSalary membulatkan dan menjepit ke batas int32 kolom database.
test('toDbSalary: bilangan bulat, terjepit ke int32', () => {
  assert.deepEqual(toDbSalary({ min: 6_500_000.4, max: 7_000_000.6, currency: 'IDR', period: 'month' }), {
    salary_min: 6_500_000, salary_max: 7_000_001, salary_currency: 'IDR', salary_period: 'month',
  })
  const big = toDbSalary({ min: 5e9, max: 9e9, currency: 'IDR', period: 'year' })  // angka sangat besar
  assert.equal(big.salary_min, 2147483647)  // min dijepit ke 2147483647
  assert.equal(big.salary_max, 2147483647)  // max dijepit juga
})

// Perilaku: angka terstruktur didahulukan; salary_range teks sebagai cadangan.
test('salaryOfPosting: angka terstruktur didahulukan, salary_range sebagai cadangan', () => {
  assert.deepEqual(salaryOfPosting({ salary_min: 8e6, salary_max: 12e6, salary_currency: 'IDR', salary_period: 'month', salary_range: 'ignored' }), {
    min: 8e6, max: 12e6, currency: 'IDR', period: 'month',
  })
  assert.deepEqual(salaryOfPosting({ salary_range: 'Rp 5jt - 7jt' }), { min: 5e6, max: 7e6, currency: 'IDR', period: 'month' })  // cadangan dari teks
  assert.equal(salaryOfPosting({}), null)  // tanpa data: null
  assert.equal(salaryOfPosting({ salary_range: 'Gaji kompetitif' }), null)  // teks tak terbaca: null
})
