// Tes unit: cache payload papan lowongan (mcp/shared/board-cache.ts) dan pencocokan kota untuk benchmark gaji (services/salary-benchmark.service.ts).
// Jenis: unit; database diganti objek palsu (fake query builder), tanpa jaringan. Jalan: `npx tsx --test tests/gel6-unit3-cache-salary.test.ts`.
// Konsep: fake/stub = objek tiruan yang meniru bentuk Supabase `.from().select().eq()...` tetapi mengembalikan data tetap (padanan `Mockery`/`DB::shouldReceive` di Laravel).
import test from 'node:test'  // test = satu kasus uji (padanan method test PHPUnit)
import assert from 'node:assert/strict'  // assert strict (===); deepEqual membandingkan isi objek
import { clearBoardCache, getOrFetchBoardPayload } from '../mcp/shared/board-cache.js'  // getOrFetchBoardPayload: ambil dari cache bila belum kedaluwarsa, bila tidak panggil fetcher; clearBoardCache mengosongkan cache
import { cityAliasOf, cityOf, salaryBenchmark } from '../services/salary-benchmark.service.js'  // cityOf = nama kota apa adanya; cityAliasOf = disamakan ke nama kota induk; salaryBenchmark = hitung median gaji rekan

// Perilaku: payload board disimpan selama TTL dan diambil ulang setelah kedaluwarsa.
// Dicegah: MCP memanggil API portal berulang-ulang untuk board yang sama sehingga lambat dan kena batas laju.
test('47.3 P2-07: getOrFetchBoardPayload menyimpan payload board selama TTL dan mengambil ulang setelah kedaluwarsa', async () => {
  clearBoardCache()  // kosongkan cache agar tes tidak terpengaruh tes lain
  let hits = 0  // penghitung berapa kali fetcher dipanggil
  const fetcher = async () => ({ jobs: [{ id: ++hits }] })  // fetcher palsu: tiap dipanggil mengembalikan lowongan dengan id naik
  const a = await getOrFetchBoardPayload('greenhouse:acme', fetcher, { ttlMs: 1000, nowMs: 10_000 })  // panggilan pertama pada waktu 10.000 ms dengan TTL 1 detik: cache kosong, fetcher jalan
  const b = await getOrFetchBoardPayload('greenhouse:acme', fetcher, { ttlMs: 1000, nowMs: 10_500 })  // panggilan kedua pada 10.500 ms (masih dalam TTL): harus dari cache
  assert.equal(hits, 1)  // harapan: fetcher hanya dipanggil 1 kali
  assert.deepEqual(a, b)  // harapan: hasil a dan b sama (data cache)

  const c = await getOrFetchBoardPayload('greenhouse:acme', fetcher, { ttlMs: 1000, nowMs: 11_500 })  // panggilan ketiga pada 11.500 ms (TTL lewat): harus mengambil ulang
  assert.equal(hits, 2)  // harapan: fetcher sekarang sudah 2 kali dipanggil
  assert.deepEqual(c, { jobs: [{ id: 2 }] })  // harapan: payload baru berisi id 2
  clearBoardCache()  // bersihkan cache lagi setelah tes
})

// Perilaku: alias kota (Jaksel, Jogja, Sby) disamakan untuk hitungan "kota sama", sedangkan cityOf tetap apa adanya.
// Dicegah: median gaji sekota meleset karena "Jakarta Selatan" dan "Jakarta Pusat" dianggap kota berbeda.
test('47.3 P3-02: cityAliasOf menyamakan alias Jakarta/Jogja untuk same_city_* sambil menjaga cityOf & mengecualikan periode year', async () => {
  assert.equal(cityOf('Jakarta Selatan, DKI Jakarta'), 'jakarta selatan')  // cityOf menjaga kota spesifik, huruf kecil
  assert.equal(cityAliasOf('Jakarta Selatan, DKI Jakarta'), 'jakarta')  // cityAliasOf menyederhanakan ke 'jakarta'
  assert.equal(cityAliasOf('Jaksel'), 'jakarta')  // singkatan 'Jaksel' juga ke jakarta
  assert.equal(cityAliasOf('Jogja, Indonesia'), 'yogyakarta')  // 'Jogja' dipetakan ke yogyakarta
  assert.equal(cityAliasOf('Sby'), 'surabaya')  // 'Sby' dipetakan ke surabaya

  // Data rekan palsu: 3 lowongan di wilayah Jakarta, 1 di Bandung, 1 di Surabaya.
  const peers = [
    { id: 'p1', title: 'Backend Engineer', location: 'Jakarta Pusat', salary_min: 10_000_000, salary_max: 12_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://a.test/1', platform_source: 'jobstreet' },  // Jakarta Pusat, gaji 10-12 juta per bulan
    { id: 'p2', title: 'Backend Engineer', location: 'Jakarta Selatan', salary_min: 10_000_000, salary_max: 12_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://a.test/2', platform_source: 'jobstreet' },  // Jakarta Selatan, gaji 10-12 juta
    { id: 'p3', title: 'Backend Engineer', location: 'Jakarta', salary_min: 11_000_000, salary_max: 13_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://a.test/3', platform_source: 'jobstreet' },  // Jakarta, gaji 11-13 juta
    { id: 'p4', title: 'Backend Engineer', location: 'Bandung', salary_min: 9_000_000, salary_max: 11_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://a.test/4', platform_source: 'jobstreet' },  // Bandung, gaji 9-11 juta
    { id: 'p5', title: 'Backend Engineer', location: 'Surabaya', salary_min: 8_000_000, salary_max: 10_000_000, salary_currency: 'IDR', salary_period: 'month', external_url: 'https://a.test/5', platform_source: 'jobstreet' },  // Surabaya, gaji 8-10 juta
  ]
  // Database palsu: setiap query mengembalikan peers, dan lowongan target berlokasi 'Jaksel'.
  const db: any = {
    from() {  // from(): dipanggil sebagai db.from('jobs'); mengembalikan rantai query
      let isSingle = false  // penanda sisa yang tidak dipakai
      const chain: any = {  // rantai query palsu: tiap method mengembalikan chain agar bisa disambung
        select() { return chain },  // select() tidak memfilter apa pun
        eq() { return chain },  // eq() tidak memfilter apa pun
        gt() { return chain },  // gt() tidak memfilter apa pun
        or() { return chain },  // or() tidak memfilter apa pun
        limit() { return Promise.resolve({ data: peers, error: null }) },  // limit() mengakhiri rantai: mengembalikan daftar rekan palsu
        maybeSingle() {  // maybeSingle() dipakai untuk mengambil lowongan target
          isSingle = true
          return Promise.resolve({ data: { id: 'target', title: 'Backend Engineer', location: 'Jaksel', visibility: 'public', created_by: null }, error: null })  // lowongan target: Backend Engineer di 'Jaksel', publik
        },
      }
      void isSingle  // tidak dipakai; hanya agar linter tidak mengeluh
      return chain  // kembalikan rantai
    },
  }
  const res = await salaryBenchmark(db, 'target', { userId: 'u1' })  // hitung benchmark untuk lowongan 'target' atas nama user u1
  assert.ok(res)  // harapan: hasil ada (bukan null)
  assert.equal(res.n, 5)  // harapan: 5 rekan terhitung
  assert.equal(res.sufficient, true)  // harapan: jumlah data cukup untuk disimpulkan
  assert.equal(res.city, 'jaksel')  // harapan: kota target tercatat apa adanya ('jaksel')
  assert.equal(res.same_city_n, 3)  // harapan: 3 rekan sekota (semua varian Jakarta digabung)
  assert.equal(res.same_city_median, 11_000_000)  // harapan: median gaji sekota = 11 juta
})
