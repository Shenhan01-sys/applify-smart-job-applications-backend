// Tes unit untuk services/salary-benchmark.service.ts: pembanding gaji lowongan dengan lowongan sejenis (persentil, kata kunci judul, filter).
// Jenis: unit dengan FakeDb (tabel jobs di memori). Jalankan: npx tsx --test tests/salary-benchmark.test.ts
// Padanan Laravel: tes query agregat (percentile) pada model Job dengan factory dan database sqlite memori.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { percentile, salaryBenchmark, titleKeywords } from '../services/salary-benchmark.service.ts'  // percentile: persentil interpolasi linear; salaryBenchmark: bandingkan satu lowongan; titleKeywords: kata kunci peran dari judul

/**
 * Pembanding gaji dengan FakeDb: persentil interpolasi linear, kata kunci judul, penyaringan (aktif, rupiah per bulan,
 * bukan lowongan itu sendiri), dan batas data cukup (>= 5).
 */

const M = 1_000_000  // satu juta rupiah, supaya angka mudah dibaca
let seq = 0  // penghitung id baris
// Pabrik: satu baris lowongan pembanding (aktif, IDR, per bulan, URL JobStreet) dengan field yang bisa ditimpa.
const row = (title: string, min: number | null, max: number | null, over: Record<string, any> = {}) => ({
  id: `c${++seq}`, title, location: 'Bandung, Indonesia', status: 'active',
  salary_min: min, salary_max: max, salary_currency: 'IDR', salary_period: 'month',
  external_url: `https://id.jobstreet.com/id/job/${seq}`, platform_source: 'jobstreet', ...over,
})
// Pabrik: lowongan target yang dibandingkan (tanpa gaji sendiri).
const target = (over: Record<string, any> = {}) => ({
  id: 'j0', title: 'Senior Data Analyst (Contract)', location: 'Jakarta Selatan, Indonesia', status: 'active',
  salary_min: null, salary_max: null, salary_currency: null, salary_period: null, ...over,
})

// Perilaku: baris seed tanpa external_url, platform httpbin, dan periode "monthly" tidak dipakai sebagai pembanding.
test('benchmark: baris seed tanpa external_url, platform httpbin, dan periode monthly tidak dipakai', async () => {
  const real = [1, 2, 3, 4, 5].map((i) => row('Data Analyst', (5 + i) * M, (7 + i) * M))  // lima pembanding sah dengan gaji naik bertahap
  const seeds = [  // tiga baris pengganggu
    row('Data Analyst', 5 * M, 20 * M, { external_url: null }),  // tanpa external_url
    row('Data Analyst', 12 * M, 20 * M, { platform_source: 'httpbin', external_url: 'https://httpbin.org/forms/post' }),  // platform contoh httpbin
    row('Data Analyst', 5 * M, 20 * M, { salary_period: 'monthly' }),  // periode tidak baku
  ]
  const db = new FakeDb({ jobs: [target(), ...real, ...seeds] })  // database berisi target, pembanding, dan pengganggu
  const b = await salaryBenchmark(db as any, 'j0')  // hitung pembanding untuk lowongan j0
  assert.equal(b?.n, 5)  // hanya lima yang dipakai
  assert.equal(b?.median, 9 * M)  // median 9 juta
})

// Perilaku: persentil memakai interpolasi linear.
test('percentile: interpolasi linear', () => {
  assert.equal(percentile([1, 2, 3, 4, 5], 0.25), 2)  // p25 dari 1..5 = 2
  assert.equal(percentile([1, 2, 3, 4, 5], 0.5), 3)
  assert.equal(percentile([1, 2, 3, 4, 5], 0.75), 4)
  assert.equal(percentile([10, 20], 0.5), 15)  // dua angka: tengah = 15
  assert.equal(percentile([10, 20, 30, 40], 0.25), 17.5)  // p25 dari empat angka = 17,5
  assert.equal(percentile([10, 20, 30, 40], 0.75), 32.5)
  assert.equal(percentile([7], 0.9), 7)  // satu angka: itu sendiri
  assert.ok(Number.isNaN(percentile([], 0.5)))  // daftar kosong: NaN
})

// Perilaku: kata kunci judul membuang tingkat jabatan, jenis kontrak, tanda baca, dan kata kurang dari 3 huruf.
test('titleKeywords: tanpa tingkat jabatan, jenis kontrak, tanda baca, dan kata < 3 huruf', () => {
  assert.deepEqual(titleKeywords('Senior Data Analyst (Contract)'), ['data', 'analyst'])  // "Senior" dan "(Contract)" dibuang
  assert.deepEqual(titleKeywords('Jr. Backend Engineer / Full-Time'), ['backend', 'engineer'])  // "Jr." dan "Full-Time" dibuang
  assert.deepEqual(titleKeywords('Staff Manager of IT & Operasional'), ['manager', 'operasional'])
  assert.deepEqual(titleKeywords('Magang Intern II'), [])  // hanya tingkat jabatan: kosong
  assert.deepEqual(titleKeywords(null), [])  // null: kosong
  // karakter yang bisa merusak filter PostgREST tidak pernah lolos ke kata kunci
  assert.deepEqual(titleKeywords('C++ dev, "x%y" (a.b)'), ['dev'])  // simbol dan kata sangat pendek dibuang
})

// Perilaku: n, p25, median, p75 dihitung dari titik tengah gaji; baris yang tidak sebanding dibuang.
test('benchmark: n, p25, median, p75 dari titik tengah; baris yang tidak sebanding dibuang', async () => {
  const db = new FakeDb({  // target dan baris pembanding campuran
    jobs: [
      target(),
      // pembanding sah (6): titik tengah 5, 7, 9, 11, 13, 15 juta
      row('Data Analyst', 4 * M, 6 * M, { location: 'Jakarta Selatan, Indonesia' }),  // sah: sama kota, dua kata kunci
      row('Senior Data Analyst', 6 * M, 8 * M, { location: 'Jakarta Selatan, Indonesia' }),
      row('Data Analyst Intern', 8 * M, 10 * M, { location: 'Jakarta Selatan, Indonesia' }),
      row('Business Data Analyst', 10 * M, 12 * M),  // sah: beda kota
      row('data analyst', 12 * M, 14 * M, { salary_currency: null, salary_period: null }),
      row('Data Analyst Lead', 15 * M, null),  // hanya batas bawah: sah memakai satu sisi
      // tidak sebanding
      row('Data Entry', 40 * M, 60 * M), // hanya 1 kata kunci, ada >= 5 baris dengan 2 kata kunci
      row('Data Analyst', 80_000, 100_000, { salary_currency: 'USD', salary_period: 'year' }),  // mata uang dolar: dibuang
      row('Data Analyst', 120 * M, 180 * M, { salary_period: 'year' }),  // periode tahunan: dibuang
      row('Data Analyst', 90 * M, 95 * M, { status: 'closed' }),  // lowongan sudah ditutup: dibuang
      row('Data Analyst', null, null),  // tanpa gaji: dibuang
      row('Akuntan', 7 * M, 9 * M),  // judul lain: dibuang
    ],
  })
  const b = await salaryBenchmark(db as any, 'j0')  // hitung pembanding
  assert.ok(b)
  assert.deepEqual(b.keywords, ['data', 'analyst'])  // kata kunci judul target
  assert.equal(b.n, 6)  // enam pembanding sah
  assert.equal(b.p25, 7_500_000)  // p25
  assert.equal(b.median, 10_000_000)  // median
  assert.equal(b.p75, 12_500_000)  // p75
  assert.equal(b.currency, 'IDR')  // mata uang IDR
  assert.equal(b.period, 'month')  // periode bulan
  assert.equal(b.sufficient, true)  // data cukup (minimal 5)
  assert.equal(b.city, 'jakarta selatan')  // kota target
  assert.equal(b.same_city_n, 3)  // tiga pembanding sekota
  assert.equal(b.same_city_median, 7_000_000)  // median sekota
})

// Perilaku: bila baris dengan dua kata kunci kurang dari 5, dipakai baris dengan kata kunci lebih longgar.
test('benchmark: kurang dari 2 kata kunci cocok dipakai bila baris dengan >= 2 kata kunci kurang dari 5', async () => {
  const db = new FakeDb({  // target dan lima pembanding dengan kecocokan berbeda
    jobs: [
      target(),
      row('Data Analyst', 8 * M, 10 * M),
      row('Data Analyst', 10 * M, 12 * M),
      row('Data Engineer', 20 * M, 24 * M),
      row('Business Analyst', 12 * M, 14 * M),
      row('Data Scientist', 16 * M, 18 * M),
    ],
  })
  const b = await salaryBenchmark(db as any, 'j0')  // hitung
  assert.ok(b)
  assert.equal(b.n, 5)  // lima pembanding terpakai
  assert.equal(b.sufficient, true)  // cukup
  assert.equal(b.median, 13 * M)  // median 13 juta
})

// Perilaku: data kurang dari 5 menghasilkan sufficient false, angka tetap dihitung dari yang ada.
test('benchmark: data kurang dari 5 -> sufficient false (angka tetap dihitung dari yang ada)', async () => {
  const db = new FakeDb({ jobs: [target(), row('Data Analyst', 8 * M, 10 * M), row('Data Analyst', 10 * M, 12 * M)] })  // hanya dua pembanding
  const b = await salaryBenchmark(db as any, 'j0')
  assert.ok(b)
  assert.equal(b.n, 2)  // n = 2
  assert.equal(b.sufficient, false)  // tidak cukup
  assert.equal(b.median, 10 * M)  // median dari dua angka
})

// Perilaku: tanpa pembanding atau judul tanpa kata kunci peran: n 0 dan tidak cukup.
test('benchmark: tidak ada pembanding, atau judul tanpa kata kunci peran -> n 0, tidak cukup', async () => {
  const none = await salaryBenchmark(new FakeDb({ jobs: [target(), row('Akuntan', 7 * M, 9 * M)] }) as any, 'j0')  // hanya "Akuntan" yang tidak sebanding
  assert.deepEqual(  // semua angka null atau 0
    { n: none!.n, p25: none!.p25, median: none!.median, p75: none!.p75, sufficient: none!.sufficient, same: none!.same_city_n },
    { n: 0, p25: null, median: null, p75: null, sufficient: false, same: 0 },
  )

  const noTokens = await salaryBenchmark(new FakeDb({ jobs: [target({ title: 'Magang Intern' }), row('Data Analyst', 8 * M, 10 * M)] }) as any, 'j0')  // judul hanya "Magang Intern" (tanpa kata kunci)
  assert.equal(noTokens!.n, 0)  // n 0
  assert.equal(noTokens!.sufficient, false)  // tidak cukup
  assert.deepEqual(noTokens!.keywords, [])  // kata kunci kosong
})

// Perilaku: lowongan tidak ada menghasilkan null; galat database dilempar.
test('benchmark: lowongan tidak ada -> null; galat DB dilempar', async () => {
  assert.equal(await salaryBenchmark(new FakeDb({ jobs: [] }) as any, 'nope'), null)  // id tidak ada: null
  const broken = new FakeDb({ jobs: [target()] })
  broken.failOn('jobs', 'select')  // paksa galat saat select jobs
  await assert.rejects(() => salaryBenchmark(broken as any, 'j0'))  // harus melempar
})
