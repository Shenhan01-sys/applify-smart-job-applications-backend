// FILE TES: mcp/__tests__/salary-normalizers.test.ts. Menguji normalizer gaji tiap portal: normalizeJobStreetItem (jobstreet/index.ts), normalizeGlintsJob dan glintsSalary (glints/index.ts),
// normalizeDeallsJob (dealls/index.ts). Jenis: tes unit murni, tanpa jaringan; fixture meniru respons asli. Cara menjalankan: `npx tsx --test mcp/__tests__/salary-normalizers.test.ts`.
// Tujuan: tiap portal menulis gaji dengan format berbeda, tetapi kolom DB sama (salary_min, salary_max, salary_currency, salary_period). Padanan Laravel: unit test pada accessor model.
import { test } from 'node:test'  // test: pendaftar kasus uji bawaan Node (padanan Pest: it)
import assert from 'node:assert/strict'  // assert strict: equal (===) dan deepEqual (isi sama), match (regex)
import { normalizeJobStreetItem } from '../jobstreet/index.js'  // normalizer JobStreet: respons mentah menjadi JobPosting standar
import { normalizeGlintsJob, glintsSalary } from '../glints/index.js'  // normalizer Glints dan pembaca gajinya
import { normalizeDeallsJob } from '../dealls/index.js'  // normalizer Dealls

/**
 * Gaji terstruktur dari tiap sumber portal. Fixture meniru respons asli (dibuktikan 2026-11-20 untuk JobStreet
 * `salaryLabel`, Glints `salaries[]`, dan Dealls `salaryRange` + `skills`); tanpa jaringan.
 */

// Pembuat item JobStreet sintetis; parameter over menimpa bidang tertentu (seperti factory Laravel: Model::factory()->state([...])).
const jobstreetItem = (over: Record<string, any> = {}) => ({
  id: '92996157', title: 'Facility Engineer',  // bentuk respons asli JobStreet: id dan judul
  advertiser: { id: '1', description: 'PT YOFC International Indonesia' },
  locations: [{ label: 'Karawang, Jawa Barat' }],
  teaser: 'Maintain facility', bulletPoints: ['BPJS'], workTypes: ['Full time'],
  ...over,  // spread: timpa bidang dengan nilai dari kasus uji
})

// Kasus: salaryLabel JobStreet dibaca menjadi angka min/max, mata uang, dan periode; teks aslinya tetap disimpan di salary_range.
test('JobStreet: salaryLabel dibaca jadi salary_min/max/currency/period; salary_range tetap teks asli', () => {
  const label = 'Rp 9.000.000 – Rp 13.000.000 per month'  // label asli portal: dua angka Rupiah per bulan
  const j = normalizeJobStreetItem(jobstreetItem({ salaryLabel: label }))!  // normalisasi lowongan
  assert.equal(j.salary_range, label)  // teks asli tidak diubah
  assert.equal(j.salary_min, 9_000_000)  // batas bawah 9 juta
  assert.equal(j.salary_max, 13_000_000)  // batas atas 13 juta
  assert.equal(j.salary_currency, 'IDR')  // Rp berarti IDR
  assert.equal(j.salary_period, 'month')  // 'per month' menjadi periode month
})

// Kasus: salaryLabel kosong, undefined, atau teks tak terbaca tidak menghasilkan bidang gaji terstruktur sama sekali.
test('JobStreet: salaryLabel kosong atau tak terbaca -> tanpa bidang gaji terstruktur', () => {
  for (const salaryLabel of ['', undefined, 'Gaji kompetitif']) {  // tiga input: string kosong, tidak ada, dan 'Gaji kompetitif' (tanpa angka)
    const j = normalizeJobStreetItem(jobstreetItem({ salaryLabel }))!  // normalisasi tiap input
    assert.equal(j.salary_min, undefined)  // min tidak diisi
    assert.equal(j.salary_max, undefined)  // max tidak diisi
    assert.equal('salary_currency' in j, false)  // kunci salary_currency tidak ada sama sekali (bukan sekadar undefined)
  }
})

// Pembuat item Glints sintetis dengan daftar salaries[] yang diberikan.
const glintsItem = (salaries: any) => ({
  id: 'abc-123', title: 'Frontend Developer', company: { name: 'PT Glints Test' },
  city: { name: 'Jakarta' }, country: { code: 'ID', name: 'Indonesia' }, salaries,
})

// Kasus: Glints memakai salaries[] bertipe BASIC (bukan ADDITIONAL); salaryMode menjadi periode.
test('Glints: salaries[] BASIC -> angka terstruktur, salaryMode menjadi periode', () => {
  const j = normalizeGlintsJob(glintsItem([  // dua entri: ADDITIONAL (tunjangan, diabaikan) dan BASIC (gaji pokok, dipakai)
    { salaryType: 'ADDITIONAL', salaryMode: 'MONTH', minAmount: 100, maxAmount: 200, CurrencyCode: 'IDR' },
    { salaryType: 'BASIC', salaryMode: 'MONTH', minAmount: 8_000_000, maxAmount: 12_000_000, CurrencyCode: 'IDR' },
  ]))!
  assert.equal(j.salary_min, 8_000_000)  // angka diambil dari BASIC, bukan dari ADDITIONAL
  assert.equal(j.salary_max, 12_000_000)
  assert.equal(j.salary_currency, 'IDR')  // mata uang dari CurrencyCode
  assert.equal(j.salary_period, 'month')  // MONTH menjadi 'month'
  assert.match(j.salary_range ?? '', /IDR \d/)  // salary_range berupa teks berformat 'IDR <angka>'
})

// Kasus: glintsSalary menangani mode YEAR/HOUR, satu sisi kosong, mata uang lain, dan data kosong (hasil null).
test('Glints: mode YEAR/HOUR, satu sisi kosong, mata uang lain, dan data kosong', () => {
  assert.equal(glintsSalary([{ salaryType: 'BASIC', salaryMode: 'YEAR', minAmount: 120_000_000, maxAmount: 180_000_000, CurrencyCode: 'IDR' }])?.period, 'year')  // mode YEAR menjadi 'year'
  assert.equal(glintsSalary([{ salaryMode: 'HOUR', minAmount: 25, maxAmount: 40, CurrencyCode: 'USD' }])?.currency, 'USD')  // mode HOUR dan USD: mata uang ikut dari data
  assert.deepEqual(glintsSalary([{ salaryType: 'BASIC', salaryMode: 'MONTH', minAmount: 6_000_000, maxAmount: null, CurrencyCode: 'IDR' }]), {  // maxAmount null: sisi atas disamakan dengan sisi bawah
    min: 6_000_000, max: 6_000_000, currency: 'IDR', period: 'month',
  })
  assert.equal(glintsSalary([]), null)  // daftar kosong: null
  assert.equal(glintsSalary(null), null)  // null: null
  assert.equal(glintsSalary([{ minAmount: 0, maxAmount: 0 }]), null)  // angka nol semua: dianggap tidak ada gaji
  const j = normalizeGlintsJob(glintsItem([]))!  // lewat normalizer penuh: daftar kosong
  assert.equal(j.salary_min, undefined)  // tidak ada salary_min
})

// Pembuat item Dealls sintetis (id, slug, role, kota, perusahaan).
const deallsItem = (over: Record<string, any> = {}) => ({
  id: '6af5a981178a2d0012976e9e', slug: 'admin-staff', role: 'Admin Staff', status: 'active',
  country: { name: 'Indonesia' }, city: { name: 'Jakarta Selatan' },
  company: { name: 'PT Dealls Uji', slug: 'pt-dealls-uji' }, employmentTypes: ['fullTime'],
  ...over,
})

// Kasus: Dealls salaryRange menjadi IDR per bulan dan skills menjadi daftar nama tanpa duplikat; entri tak valid dibuang.
test('Dealls: salaryRange -> IDR per bulan; skills -> daftar nama tanpa duplikat', () => {
  const j = normalizeDeallsJob(deallsItem({  // salaryRange start/end dan daftar skills campur aduk (duplikat, spasi, tanpa nama, string biasa)
    salaryRange: { start: 2_800_000, end: 3_000_000 }, salaryType: 'paid',
    skills: [{ name: 'IT' }, { name: 'Excel' }, { name: 'IT' }, { name: '  ' }, { id: 'x' }, 'Komunikasi'],
  }))!
  assert.equal(j.salary_min, 2_800_000)  // batas bawah dari start
  assert.equal(j.salary_max, 3_000_000)  // batas atas dari end
  assert.equal(j.salary_currency, 'IDR')  // Dealls selalu dalam Rupiah
  assert.equal(j.salary_period, 'month')  // Dealls selalu per bulan
  assert.match(j.salary_range ?? '', /^IDR 2\.800\.000 - 3\.000\.000 \/ month$/)  // teks salary_range diformat 'IDR 2.800.000 - 3.000.000 / month'
  assert.deepEqual(j.skills, ['IT', 'Excel', 'Komunikasi'])  // duplikat IT digabung; entri kosong dan tanpa nama dibuang; string biasa diterima
})

// Kasus: salaryRange null atau nol dan skills kosong tidak menghasilkan bidang gaji maupun skills.
test('Dealls: salaryRange null/nol dan tanpa skills -> tanpa bidang gaji maupun skills', () => {
  for (const salaryRange of [null, undefined, { start: 0, end: 0 }]) {  // tiga input: null, tidak ada, dan nol semua
    const j = normalizeDeallsJob(deallsItem({ salaryRange, skills: [] }))!  // normalisasi dengan skills kosong
    assert.equal(j.salary_min, undefined)  // tidak ada salary_min
    assert.equal(j.salary_range, undefined)  // tidak ada salary_range
    assert.equal('skills' in j, false)  // kunci skills tidak dibuat bila kosong
  }
})
