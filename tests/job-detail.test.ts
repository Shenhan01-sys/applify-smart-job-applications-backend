// Tes unit untuk services/job-detail.service.ts: mengambil halaman detail lowongan (JobStreet dan Dealls),
// mengurai deskripsi, syarat, dan gaji, lalu melengkapi baris `jobs` di database lewat `enrichJob`.
// Jenis tes: unit dengan fetch tiruan dan database tiruan. Tidak ada jaringan dan tidak ada Supabase sungguhan.
// Jalankan: `npx tsx --test tests/job-detail.test.ts` dari folder backend.
// Padanan Laravel: `Http::fake([...])` untuk fetch tiruan, factory untuk fixture HTML, dan `FakeDb` mirip database SQLite in-memory.
// Konsep: `test(nama, fungsi)` dari node:test mirip `it()` di Pest; `assert.equal` membandingkan dengan `===` (strict),
// `assert.deepEqual` membandingkan isi objek/larik, `assert.match` mencocokkan regex, `assert.ok` memeriksa nilai truthy.
import { test } from 'node:test'  // Mengambil fungsi `test` dari runner bawaan Node (tanpa Jest/Vitest)
import assert from 'node:assert/strict'  // `assert` mode strict: equal berarti ===, deepEqual membandingkan isi secara ketat
import { FakeDb } from './helpers/fakeDb.ts'  // FakeDb: database tiruan di memori yang meniru query builder Supabase (select/insert/update)
// Fungsi yang diuji, semuanya dari services/job-detail.service.ts.
import {
  descriptionToText,
  enrichJob,
  extractRequirements,
  fetchJobDetail,
  fetchJobDetailResult,
  hasRealRequirements,
  isClosedJobPage,
  parseJsonLdJobPosting,
  parseSeekReduxData,
} from '../services/job-detail.service.ts'  // Sumber kode yang diuji

// Penjelasan fixture: HTML di bawah dipangkas dari bentuk halaman asli, jadi parser diuji pada struktur yang nyata.
/**
 * Detail lowongan dengan fetch tiruan: fixture HTML yang dipangkas dari bentuk halaman asli (JobStreet:
 * baris `window.SEEK_REDUX_DATA = {...};`, Dealls: JSON-LD JobPosting). Tidak ada jaringan.
 */

// Isi deskripsi JobStreet: tiga bagian (About, Requirements, Benefits) dalam HTML, dipakai berulang oleh banyak tes.
const JOBSTREET_CONTENT =
  '<h2>About the Role</h2><p>Kami mencari Data Analyst untuk tim bisnis. Anda akan menyusun laporan mingguan &amp; dashboard.</p>' +
  '<h2>Requirements</h2><ul><li>Minimal S1 Statistik atau Teknik Informatika</li><li>Menguasai SQL dan Python</li><li>Pengalaman minimal 2 tahun sebagai analis data</li></ul>' +
  '<h2>Benefits</h2><ul><li>BPJS Kesehatan</li><li>Bonus tahunan</li></ul>'

// Pembuat halaman JobStreet palsu: menaruh objek lowongan di baris `window.SEEK_REDUX_DATA = {...}` seperti situs asli.
const seekHtml = (job: Record<string, any>) =>
  `<!doctype html><html><head><title>Data Analyst</title></head><body><div id="root"></div>\n` +
  `<script>window.SEEK_REDUX_DATA = ${JSON.stringify({ config: { a: '{"not":"json"}' }, jobdetails: { result: { job } } })};</script>\n` +  // Ada string berisi kurung kurawal dan JSON di dalamnya, untuk menguji parser agar tidak salah potong
  `<script>window.other = 1;</script></body></html>`

// Lowongan JobStreet contoh: konten HTML, gaji label, tipe kerja, lokasi, klasifikasi, dan teaser.
const SEEK_JOB = {
  content: JOBSTREET_CONTENT,  // Isi deskripsi dari konstanta di atas
  salary: { label: 'Rp 9.000.000 – Rp 13.000.000 per month' },  // Gaji dalam bentuk label teks, bukan angka, jadi harus diurai
  workTypes: { label: 'Full time' },
  location: { label: 'Jakarta Selatan' },
  classifications: [{ label: 'Information & Communication Technology' }],
  abstract: 'Data Analyst {curly} "quoted" teaser',
}

// Deskripsi Dealls contoh: ada paragraf, judul Kualifikasi, dan daftar butir.
const DEALLS_DESC =
  '<p>Mengelola administrasi harian kantor.</p><p><strong>Kualifikasi:</strong></p>' +
  '<ul><li>Fresh graduate semua jurusan</li><li>Teliti dan mampu bekerja dalam tim</li></ul><p><strong>Benefit</strong></p><ul><li>Makan siang</li></ul>'

// Pembuat data JSON-LD JobPosting (format schema.org yang dipakai Dealls) dengan opsi `over` untuk menimpa bidang.
const deallsLd = (over: Record<string, any> = {}) => ({
  '@context': 'https://schema.org',
  '@type': 'JobPosting',
  title: 'Admin Staff',  // Judul lowongan
  description: DEALLS_DESC,  // Deskripsi HTML
  // Gaji bulanan 2,8 juta sampai 3 juta rupiah.
  baseSalary: {
    '@type': 'MonetaryAmount', currency: 'IDR',
    value: { '@type': 'QuantitativeValue', unitText: 'MONTH', minValue: 2_800_000, maxValue: 3_000_000 },
  },
  employmentType: 'FULL_TIME',
  skills: 'Excel, Komunikasi, Excel',  // Skills dengan duplikat (Excel dua kali), untuk menguji deduplikasi
  ...over,  // Timpa bidang tertentu sesuai kebutuhan tes
})

// Membungkus JSON-LD ke dalam halaman HTML Dealls tiruan.
const deallsHtml = (ld: any) =>
  `<html><head><script type="application/ld+json" data-next-head="">${JSON.stringify(ld)}</script></head><body><div id="__next"></div></body></html>`

// Fetch tiruan: peta URL ke Response. Mencatat setiap panggilan agar tes bisa memeriksa header dan jumlah permintaan.
/** fetch tiruan: peta URL -> Response (atau fungsi); mencatat setiap panggilan. */
function fakeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: Array<{ url: string; init: any }> = []  // Daftar panggilan yang masuk, untuk dicek di assert
  const impl = (async (input: any, init: any) => {
    const url = String(input)  // `input` bisa string atau URL, jadi diubah menjadi string
    calls.push({ url, init })  // Catat url dan opsi (init) yang dipakai pemanggil
    const handler = routes[url]
    if (!handler) return new Response('nope', { status: 404 })  // URL tak dikenal menghasilkan 404, seperti server sungguhan
    return handler()
  }) as unknown as typeof fetch
  return { impl, calls }  // Kembalikan fungsi fetch tiruan dan catatan panggilannya
}

// Pembantu: membuat handler yang mengembalikan Response dengan isi, status, dan header tertentu.
const html = (body: string, status = 200, headers: Record<string, string> = {}) => () => new Response(body, { status, headers })

const JS_URL = 'https://id.jobstreet.com/id/job/92996157'  // URL JobStreet contoh
const DL_URL = 'https://dealls.com/loker/admin-staff~pt-dealls-uji'  // URL Dealls contoh

// Kelompok 1: parsing halaman (JobStreet dan Dealls).
// ---- parsing halaman --------------------------------------------------------------------------------------

// Perilaku: halaman JobStreet dengan SEEK_REDUX_DATA menghasilkan deskripsi teks, daftar syarat, dan gaji terstruktur.
// Kenapa penting: tanpa ini lowongan tersimpan hanya dengan teaser singkat dan skor kecocokan jadi tidak akurat.
test('JobStreet: baris SEEK_REDUX_DATA -> deskripsi teks, syarat, gaji', async () => {
  const { impl, calls } = fakeFetch({ [JS_URL]: html(seekHtml(SEEK_JOB)) })  // Fetch tiruan hanya mengenal satu URL JobStreet
  const d = await fetchJobDetail('jobstreet', JS_URL, impl)  // Panggil fungsi asli dengan fetch tiruan (injeksi dependensi)
  assert.ok(d)  // Hasil tidak boleh null
  assert.equal(calls.length, 1)  // Tepat satu permintaan HTTP
  assert.match(calls[0].init.headers['User-Agent'], /Mozilla\/5\.0/)  // Header User-Agent harus menyerupai browser agar tidak ditolak situs
  assert.equal(calls[0].init.redirect, 'manual')  // Redirect ditangani manual supaya host tujuan bisa diperiksa dulu
  assert.match(d.descriptionText, /^About the Role\nKami mencari Data Analyst/)  // Teks diawali judul bagian, HTML sudah dibersihkan menjadi teks polos
  assert.match(d.descriptionText, /dashboard\./)  // Entitas `&amp;` sudah menjadi `&` dan kalimat utuh
  assert.match(d.descriptionText, /• Menguasai SQL dan Python/)  // Butir daftar diberi tanda `•`
  assert.equal(d.descriptionHtml, JOBSTREET_CONTENT)  // HTML asli ikut disimpan apa adanya
  assert.deepEqual(d.requirements, [  // Tiga butir syarat diambil dari bagian Requirements
    'Minimal S1 Statistik atau Teknik Informatika',
    'Menguasai SQL dan Python',
    'Pengalaman minimal 2 tahun sebagai analis data',
  ])
  assert.deepEqual(d.salary, { min: 9_000_000, max: 13_000_000, currency: 'IDR', period: 'month' })  // Gaji "Rp 9.000.000 – Rp 13.000.000 per month" diurai menjadi angka min, max, mata uang, periode
  assert.deepEqual(d.skills, [])  // Skills kosong karena JobStreet tidak memberi daftar skill
})

// Perilaku: gaji bisa berupa teks polos atau null, dan JSON dengan kurung kurawal di dalam string tidak merusak parser.
// Kenapa penting: parser yang memotong berdasarkan kurung bisa salah baca dan menghasilkan data kosong.
test('JobStreet: salary string polos, salary null, dan JSON dengan kurung kurawal di dalam string', async () => {
  assert.equal(  // Gaji "Rp 5jt - 7jt" harus terbaca maksimum 7 juta
    (await fetchJobDetail('jobstreet', JS_URL, fakeFetch({ [JS_URL]: html(seekHtml({ ...SEEK_JOB, salary: 'Rp 5jt - 7jt' })) }).impl))!.salary?.max,
    7_000_000,
  )
  assert.equal((await fetchJobDetail('jobstreet', JS_URL, fakeFetch({ [JS_URL]: html(seekHtml({ ...SEEK_JOB, salary: null })) }).impl))!.salary, null)  // Gaji null menghasilkan salary null, bukan error
  const parsed = parseSeekReduxData(seekHtml(SEEK_JOB))  // Parser menerima string HTML dan mengembalikan objek
  assert.equal(parsed.config.a, '{"not":"json"}')  // String berisi kurung kurawal tetap utuh
  assert.equal(parseSeekReduxData('<html>tanpa data</html>'), null)  // Halaman tanpa data menghasilkan null
  assert.equal(parseSeekReduxData('window.SEEK_REDUX_DATA = {rusak'), null)  // JSON rusak (tidak tertutup) menghasilkan null, bukan melempar galat
})

// Perilaku: bila SEEK_REDUX_DATA tidak ada, JSON-LD dipakai sebagai cadangan; bila keduanya tidak ada hasilnya null/not_found.
test('JobStreet: tanpa SEEK_REDUX_DATA memakai JSON-LD sebagai cadangan; tanpa keduanya -> null', async () => {
  const withLd = deallsHtml(deallsLd())  // Halaman berisi JSON-LD saja
  const d = await fetchJobDetail('jobstreet', JS_URL, fakeFetch({ [JS_URL]: html(withLd) }).impl)  // JobStreet jatuh ke cadangan JSON-LD
  assert.ok(d)  // Hasil tetap ada
  assert.deepEqual(d.requirements, ['Fresh graduate semua jurusan', 'Teliti dan mampu bekerja dalam tim'])  // Syarat diambil dari daftar di deskripsi JSON-LD
  const r = await fetchJobDetailResult('jobstreet', JS_URL, fakeFetch({ [JS_URL]: html('<html><body>kosong</body></html>') }).impl)  // Halaman kosong tanpa data apa pun
  assert.equal(r.ok, false)  // `ok` bernilai false
  assert.equal(r.reason, 'not_found')  // Alasan gagal: tidak ditemukan
})

// Perilaku: halaman Dealls dengan JSON-LD menghasilkan deskripsi, syarat, gaji bulanan, dan daftar skill unik.
test('Dealls: JSON-LD JobPosting -> deskripsi, syarat, gaji bulanan, skills', async () => {
  const { impl } = fakeFetch({ [DL_URL]: html(deallsHtml(deallsLd())) })  // Fetch tiruan untuk satu URL Dealls
  const d = await fetchJobDetail('dealls', DL_URL, impl)  // Platform `dealls` memakai parser JSON-LD
  assert.ok(d)  // Hasil ada
  assert.match(d.descriptionText, /^Mengelola administrasi harian kantor\.\nKualifikasi:/)  // Deskripsi teks diawali paragraf pertama lalu judul Kualifikasi
  assert.deepEqual(d.requirements, ['Fresh graduate semua jurusan', 'Teliti dan mampu bekerja dalam tim'])  // Syarat dari butir di bawah judul Kualifikasi
  assert.deepEqual(d.salary, { min: 2_800_000, max: 3_000_000, currency: 'IDR', period: 'month' })  // Gaji bulanan 2,8 juta sampai 3 juta
  assert.deepEqual(d.skills, ['Excel', 'Komunikasi'])  // Skill "Excel" muncul sekali (duplikat dibuang)
})

// Pembuat halaman Dealls asli: objek lowongan ada di `__NEXT_DATA__` (dehydratedState), dan ada objek i18n yang juga punya kunci `requirements`.
// Objek i18n itu harus diabaikan karena bukan lowongan.
/** Halaman Dealls asli: objek lowongan di __NEXT_DATA__ (dehydratedState), dan objek i18n yang juga punya `requirements`. */
const deallsNextHtml = (node: Record<string, any>, ld?: any) =>
  `<html><head>${ld ? `<script type="application/ld+json" data-next-head="">${JSON.stringify(ld)}</script>` : ''}</head><body>` +
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: {
      _nextI18Next: { initialI18nStore: { idn: { jobDetail: { requirements: 'Kualifikasi', benefits: 'Benefit Perusahaan' } } } },
      dehydratedState: { queries: [{ state: { data: { id: 'x1', role: 'Admin Staff', ...node } } }] },
    } },
  })}</script></body></html>`

// Perilaku: `__NEXT_DATA__` memisahkan tanggung jawab dan kualifikasi, syarat diambil langsung dari bidang `requirements`.
// Kenapa penting: dulu syarat bisa tercampur dengan tanggung jawab sehingga kartu lowongan menampilkan syarat yang salah.
test('Dealls: __NEXT_DATA__ memisahkan tanggung jawab dan kualifikasi; syarat diambil langsung dari bidang requirements', async () => {
  const page = deallsNextHtml({
    responsibilities: '<ul><li>Mencatat administrasi harian</li><li>Menyiapkan laporan</li></ul>',
    requirements: '<p><br></p><ul><li>Pendidikan minimal S1 semua jurusan</li><li><strong>Teliti</strong> dan bertanggung jawab</li></ul>',
    salaryRange: { start: 3_000_000, end: 4_000_000 }, salaryType: 'paid',
  }, deallsLd())
  const d = await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(page) }).impl)  // Ambil detail dari halaman yang berisi `__NEXT_DATA__` dan JSON-LD
  assert.ok(d)  // Hasil ada
  // Deskripsi gabungan: judul "Deskripsi Pekerjaan" lalu butir tanggung jawab, lalu judul "Kualifikasi" lalu butir syarat.
  assert.equal(
    d.descriptionText,
    'Deskripsi Pekerjaan\n• Mencatat administrasi harian\n• Menyiapkan laporan\nKualifikasi\n• Pendidikan minimal S1 semua jurusan\n• Teliti dan bertanggung jawab',
  )
  assert.deepEqual(d.requirements, ['Pendidikan minimal S1 semua jurusan', 'Teliti dan bertanggung jawab'])  // Syarat bersih: tag HTML dan awalan dibuang
  assert.deepEqual(d.salary, { min: 3_000_000, max: 4_000_000, currency: 'IDR', period: 'month' })  // Gaji dari salaryRange 3 juta sampai 4 juta, periode bulan
  assert.deepEqual(d.skills, ['Excel', 'Komunikasi'], 'skills dari JSON-LD bila ada')  // Skills diambil dari JSON-LD bila ada
  // teks yang tersimpan tetap bisa diurai ulang menjadi syarat yang sama
  assert.deepEqual(extractRequirements(d.descriptionText), d.requirements)  // Teks yang disimpan bila diurai ulang menghasilkan syarat yang sama (konsisten)
})

// Perilaku: tanpa syarat, syarat kosong, atau salaryRange null, hasilnya requirements kosong dan gaji jatuh ke JSON-LD.
test('Dealls: __NEXT_DATA__ tanpa syarat, atau syarat kosong, atau salaryRange null -> requirements [] dan gaji dari JSON-LD', async () => {
  const noReq = deallsNextHtml({ responsibilities: '<p>Mengelola administrasi harian kantor.</p>', requirements: '<p><br></p>', salaryRange: null }, deallsLd())  // Halaman tanpa syarat (hanya `<p><br></p>`) dan salaryRange null
  const d = await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(noReq) }).impl)  // Ambil detailnya
  assert.ok(d)  // Hasil tetap ada
  assert.deepEqual(d.requirements, [])  // Syarat kosong
  assert.equal(d.descriptionText, 'Deskripsi Pekerjaan\nMengelola administrasi harian kantor.')  // Deskripsi hanya berisi bagian tanggung jawab
  assert.deepEqual(d.salary, { min: 2_800_000, max: 3_000_000, currency: 'IDR', period: 'month' })  // Gaji diambil dari JSON-LD karena salaryRange null

  const bare = deallsNextHtml({ responsibilities: '<p>Admin.</p>', requirements: '<ul><li>Teliti</li></ul>', salaryRange: null })  // Halaman tanpa JSON-LD dan salaryRange null
  assert.equal((await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(bare) }).impl))!.salary, null)  // Tanpa sumber gaji sama sekali, salary null

  // Objek i18n saja (tanpa `role`) bukan lowongan, jadi parser jatuh ke JSON-LD.
  // hanya objek i18n (tanpa `role`) -> bukan lowongan; jatuh ke JSON-LD
  const i18nOnly = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { jobDetail: { requirements: 'Kualifikasi' } } })}</script>${deallsHtml(deallsLd())}`
  assert.deepEqual((await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(i18nOnly) }).impl))!.requirements, ['Fresh graduate semua jurusan', 'Teliti dan mampu bekerja dalam tim'])
})

// Perilaku: `parseJsonLdJobPosting` menangani `@graph`, larik, `@type` berupa larik, HTML ter-escape, dan JSON rusak.
test('Dealls: @graph, larik, deskripsi HTML ter-escape, baseSalary angka tunggal, @type larik', () => {
  const graph = { '@context': 'https://schema.org', '@graph': [{ '@type': 'WebSite', name: 'x' }, deallsLd()] }  // Struktur `@graph` berisi WebSite dan JobPosting
  assert.equal(parseJsonLdJobPosting(deallsHtml(graph))?.title, 'Admin Staff')  // JobPosting dalam @graph ditemukan
  assert.equal(parseJsonLdJobPosting(deallsHtml([{ '@type': 'Organization' }, deallsLd({ '@type': ['Thing', 'JobPosting'] })]))?.title, 'Admin Staff')  // Larik JSON-LD dan @type larik ['Thing','JobPosting'] juga dikenali
  assert.equal(parseJsonLdJobPosting('<html><script type="application/ld+json">{"@type":"Organization"}</script></html>'), null)  // Tipe Organization bukan lowongan, hasil null
  assert.equal(parseJsonLdJobPosting('<script type="application/ld+json">{rusak</script>'), null)  // JSON rusak menghasilkan null

  const escaped = descriptionToText('&lt;p&gt;Tugas&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Satu&lt;/li&gt;&lt;li&gt;Dua &amp;amp; tiga&lt;/li&gt;&lt;/ul&gt;')  // Deskripsi yang ter-escape (`&lt;p&gt;`) harus dibuka dulu menjadi HTML lalu teks
  assert.equal(escaped, 'Tugas\n• Satu\n• Dua & tiga')  // Hasil teks dengan butir dan `&amp;` menjadi `&`
})

// Perilaku: baseSalary berupa angka tunggal menjadi min dan max sama, dan satuan YEAR dikenali.
test('Dealls: baseSalary angka tunggal dan unit YEAR/HOUR', async () => {
  const one = deallsLd({ baseSalary: { currency: 'IDR', value: { unitText: 'MONTH', value: 4_500_000 } } })  // Gaji angka tunggal 4,5 juta per bulan
  assert.deepEqual((await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(deallsHtml(one)) }).impl))!.salary, {
    min: 4_500_000, max: 4_500_000, currency: 'IDR', period: 'month',
  })
  const yr = deallsLd({ baseSalary: { currency: 'USD', value: { unitText: 'YEAR', minValue: 60_000, maxValue: 80_000 } } })  // Gaji dolar per tahun, 60 ribu sampai 80 ribu
  assert.equal((await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(deallsHtml(yr)) }).impl))!.salary?.period, 'year')  // Periode terbaca `year`
  const none = deallsLd({ baseSalary: undefined })  // baseSalary dihapus
  assert.equal((await fetchJobDetail('dealls', DL_URL, fakeFetch({ [DL_URL]: html(deallsHtml(none)) }).impl))!.salary, null)  // Tanpa baseSalary, salary null
})

// Kelompok 2: keamanan fetch. Parser tidak boleh membuka alamat sembarang karena URL berasal dari data yang bisa dimanipulasi.
// ---- keamanan fetch ---------------------------------------------------------------------------------------

// Perilaku: host lain, http biasa, port khusus, kredensial dalam URL, dan platform lain ditolak tanpa melakukan fetch.
// Kenapa penting: mencegah SSRF, yaitu server dipaksa membuka alamat internal seperti metadata cloud.
test('allowlist: host lain, http, port khusus, kredensial, platform lain (Glints) ditolak tanpa fetch', async () => {
  const { impl, calls } = fakeFetch({})  // Fetch tiruan tanpa rute: setiap panggilan akan terlihat di `calls`
  const bad: Array<[string, string]> = [  // Daftar pasangan [platform, url] yang harus ditolak
    ['jobstreet', 'https://evil.example/id/job/1'],
    ['jobstreet', 'https://id.jobstreet.com.evil.example/id/job/1'],
    ['jobstreet', 'http://id.jobstreet.com/id/job/1'],
    ['jobstreet', 'https://id.jobstreet.com:8443/id/job/1'],
    ['jobstreet', 'https://user:pw@id.jobstreet.com/id/job/1'],
    ['jobstreet', 'https://dealls.com/loker/x'], // host Dealls dengan platform JobStreet
    ['dealls', 'https://id.jobstreet.com/id/job/1'],
    ['glints', 'https://glints.com/id/opportunities/jobs/abc'],
    ['kalibrr', 'https://www.kalibrr.com/c/x/jobs/1/y'],
    ['jobstreet', 'http://169.254.169.254/latest/meta-data'],  // Alamat metadata cloud (internal) harus ditolak
    ['jobstreet', 'bukan url'],
    ['', ''],
  ]
  for (const [platform, url] of bad) {  // Ulangi untuk setiap kasus
    const r = await fetchJobDetailResult(platform, url, impl)  // Panggil versi yang mengembalikan alasan
    assert.equal(r.ok, false, `${platform} ${url}`)  // Hasil tidak ok
    assert.equal(r.reason, 'unsupported', `${platform} ${url}`)  // Alasan `unsupported` (tidak didukung)
    assert.equal(await fetchJobDetail(platform, url, impl), null)  // Versi sederhana mengembalikan null
  }
  assert.equal(calls.length, 0)  // Tidak ada satu pun fetch yang dilakukan
})

// Perilaku: tujuan redirect dicek dulu sebelum diikuti, redirect sah ke host yang sama diikuti, dan loop redirect berhenti.
// Kenapa penting: situs bisa mengalihkan ke alamat internal; kita tidak boleh ikut.
test('redirect: host tujuan dicek sebelum diikuti; redirect sah (host sama) diikuti', async () => {
  const evil = fakeFetch({ [JS_URL]: html('', 302, { location: 'https://evil.example/steal' }) })  // Server mengalihkan ke host asing
  const r = await fetchJobDetailResult('jobstreet', JS_URL, evil.impl)  // Panggil dengan fetch tiruan itu
  assert.equal(r.reason, 'unsupported')  // Ditolak sebagai `unsupported`
  assert.equal(evil.calls.length, 1, 'host asing tidak pernah diminta')  // Hanya satu permintaan: host asing tidak pernah diminta

  const internal = fakeFetch({ [JS_URL]: html('', 301, { location: 'http://127.0.0.1:8080/x' }) })  // Server mengalihkan ke alamat loopback internal
  assert.equal((await fetchJobDetailResult('jobstreet', JS_URL, internal.impl)).reason, 'unsupported')  // Ditolak
  assert.equal(internal.calls.length, 1)  // Hanya satu permintaan

  const ok = fakeFetch({  // Redirect sah: path di host yang sama
    [JS_URL]: html('', 302, { location: '/id/job/92996157?type=standard' }),
    'https://id.jobstreet.com/id/job/92996157?type=standard': html(seekHtml(SEEK_JOB)),
  })
  assert.ok(await fetchJobDetail('jobstreet', JS_URL, ok.impl))  // Hasil akhirnya terambil
  assert.equal(ok.calls.length, 2)  // Dua permintaan: awal lalu tujuan redirect

  const loop = fakeFetch({ [JS_URL]: html('', 302, { location: JS_URL }) })  // Redirect ke dirinya sendiri (loop)
  assert.equal((await fetchJobDetailResult('jobstreet', JS_URL, loop.impl)).reason, 'failed')  // Setelah beberapa kali, menyerah dengan alasan `failed`
  assert.equal(loop.calls.length, 4, 'tiga redirect lalu menyerah')  // Total empat permintaan: awal ditambah tiga redirect
})

// Perilaku: status 404/410 berarti lowongan dihapus (`gone`), status lain seperti 403/500 atau galat jaringan berarti `failed`.
// Kenapa penting: pemisahan ini menentukan apakah lowongan ditandai ditutup atau hanya dicoba lagi nanti.
test('status HTTP: 404/410 -> gone (lowongan dihapus); 403/500 -> failed; galat jaringan -> failed', async () => {
  const code = async (status: number) =>  // Pembantu: ambil alasan untuk status HTTP tertentu
    (await fetchJobDetailResult('jobstreet', JS_URL, fakeFetch({ [JS_URL]: html('x', status) }).impl)).reason
  assert.equal(await code(404), 'gone')  // 404 berarti gone
  assert.equal(await code(410), 'gone')  // 410 berarti gone
  assert.equal(await code(403), 'failed')  // 403 (diblokir) berarti failed, bukan gone
  assert.equal(await code(500), 'failed')  // 500 berarti failed
  const boom = (async () => {  // Fetch yang melempar TypeError seperti galat jaringan
    throw new TypeError('fetch failed')
  }) as unknown as typeof fetch
  assert.equal((await fetchJobDetailResult('jobstreet', JS_URL, boom)).reason, 'failed')  // Galat jaringan menghasilkan failed
})

// Perilaku: batas ukuran respons. Header content-length besar atau isi melebihi batas membuat gagal; di bawah batas lolos.
// Kenapa penting: mencegah halaman raksasa menghabiskan memori worker.
test('batas ukuran: content-length besar atau isi melebihi batas -> gagal; di bawah batas lolos', async () => {
  const big = 'x'.repeat(5000)  // Isi tambahan 5000 karakter
  const viaHeader = fakeFetch({ [JS_URL]: html(seekHtml(SEEK_JOB), 200, { 'content-length': '99999999' }) })  // Header content-length 99 juta byte
  assert.equal((await fetchJobDetailResult('jobstreet', JS_URL, viaHeader.impl)).reason, 'failed')  // Ditolak dari header saja

  const viaBody = fakeFetch({ [JS_URL]: html(big + seekHtml(SEEK_JOB)) })  // Isi lebih besar dari batas 4000 byte
  assert.equal((await fetchJobDetailResult('jobstreet', JS_URL, viaBody.impl, { maxBytes: 4000 })).reason, 'failed')  // Ditolak saat membaca isi
  assert.ok(await fetchJobDetail('jobstreet', JS_URL, viaBody.impl, { maxBytes: 1_000_000 }))  // Batas dinaikkan jadi 1 juta byte, isi lolos
})

// Perilaku: fetch yang menggantung dibatalkan lewat AbortSignal setelah batas waktu dan dianggap gagal.
// Kenapa penting: satu situs yang lambat tidak boleh menahan antrean pekerjaan selamanya.
test('waktu tunggu: fetch yang menggantung dihentikan dan dianggap gagal', async () => {
  const hang = ((_url: any, init: any) =>  // Fetch yang tidak pernah selesai kecuali dibatalkan
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')))  // Saat sinyal batal terpicu, promise ditolak
    })) as unknown as typeof fetch
  const t0 = Date.now()  // Catat waktu mulai
  const r = await fetchJobDetailResult('jobstreet', JS_URL, hang, { timeoutMs: 30 })  // Batas waktu 30 milidetik
  assert.equal(r.ok, false)  // Tidak ok
  assert.equal(r.reason, 'failed')  // Alasan failed
  assert.ok(Date.now() - t0 < 2000)  // Selesai jauh di bawah 2 detik, jadi tidak menggantung
})

// Kelompok 3: `extractRequirements`, yaitu mengambil butir syarat dari teks deskripsi.
// ---- extractRequirements ----------------------------------------------------------------------------------

// Perilaku: butir di bawah judul syarat (Indonesia atau Inggris) diambil, awalan butir dibuang, dan berhenti di judul berikutnya.
test('extractRequirements: butir di bawah judul Indonesia/Inggris, awalan butir dibuang, berhenti di judul berikutnya', () => {
  const text = [  // Teks contoh dengan beberapa judul dan awalan butir berbeda (•, -, 1., a))
    'About the role', 'Kami mencari analis data.',
    'Kualifikasi:', '• Minimal S1', '- Menguasai SQL', '1. Mampu bekerja dalam tim', 'a) Domisili Jakarta',
    'Benefits', '• BPJS',
  ].join('\n')
  assert.deepEqual(extractRequirements(text), ['Minimal S1', 'Menguasai SQL', 'Mampu bekerja dalam tim', 'Domisili Jakarta'])  // Hanya empat butir di bawah Kualifikasi, tanpa awalan dan tanpa bagian Benefits

  for (const heading of ['Persyaratan', 'Syarat Umum', 'Requirements', 'Job Requirements', 'Minimum Qualifications', 'What you need', 'Skills & Qualifications', 'Skills:', 'Kualifikasi Pelamar']) {  // Berbagai variasi judul syarat harus dikenali
    assert.deepEqual(extractRequirements(`${heading}\n• Satu\n• Dua`), ['Satu', 'Dua'], heading)  // Setiap judul menghasilkan dua butir yang sama
  }
})

// Perilaku: tanpa judul syarat hasilnya kosong; judul lain menghentikan bagian; sub-judul dilewati; maksimum 15 butir dan 200 karakter.
test('extractRequirements: tanpa judul syarat -> kosong; judul lain berhenti; sub-judul dilewati; batas 15 butir dan 200 karakter', () => {
  assert.deepEqual(extractRequirements('Kami mencari analis data.\n• Menguasai SQL\n• Excel'), [])  // Tanpa judul syarat, butir bukan syarat
  assert.deepEqual(extractRequirements(''), [])  // Teks kosong menghasilkan larik kosong
  assert.deepEqual(extractRequirements(null), [])  // null juga aman
  // butir yang kebetulan memuat kata "skills" bukan judul
  assert.deepEqual(extractRequirements('Responsibilities\n• Strong SQL skills\n• Skills in Python and R'), [])  // Butir yang kebetulan memuat kata "skills" bukan judul
  // sub-judul berakhiran titik dua tidak jadi butir; bagian berhenti di "Responsibilities"
  assert.deepEqual(  // Sub-judul berakhiran titik dua tidak jadi butir
    extractRequirements('Requirements\nPengalaman:\n• 2 tahun\nPendidikan:\n• S1\nResponsibilities\n• Laporan'),
    ['2 tahun', 'S1'],
  )
  // paragraf tanpa penanda butir tetap diambil sampai judul berikutnya
  assert.deepEqual(extractRequirements('Kualifikasi\nMinimal lulusan S1 Akuntansi dengan IPK 3.0.\nMenguasai Excel tingkat lanjut.\nTentang kami\nPT Uji'), [  // Paragraf tanpa penanda butir tetap diambil sampai judul berikutnya
    'Minimal lulusan S1 Akuntansi dengan IPK 3.0.',
    'Menguasai Excel tingkat lanjut.',
  ])
  const many = `Requirements\n${Array.from({ length: 30 }, (_, i) => `• Butir ${i + 1}`).join('\n')}`  // Tiga puluh butir
  assert.equal(extractRequirements(many).length, 15)  // Dipotong jadi 15
  const long = extractRequirements(`Requirements\n• ${'a'.repeat(500)}`)  // Satu butir 500 karakter
  assert.equal(long[0].length, 200)  // Dipotong jadi 200 karakter
})

// Perilaku: butir pendek tanpa awalan yang muncul setelah butir berawalan dianggap judul bagian berikutnya.
test('extractRequirements: butir pendek tanpa awalan setelah butir berawalan dianggap judul berikutnya', () => {
  assert.deepEqual(extractRequirements('Requirements\n• Satu\n• Dua\nHow we work\n• Remote'), ['Satu', 'Dua'])  // "How we work" dianggap judul, sehingga "Remote" tidak ikut
})

// Perilaku: `hasRealRequirements` membedakan syarat sungguhan dari daftar tag skill pendek.
// Kenapa penting: tag seperti "Excel" bukan syarat, jadi lowongan itu masih perlu dilengkapi dari halaman.
test('hasRealRequirements: daftar tag (skill pendek) belum dianggap syarat', () => {
  assert.equal(hasRealRequirements([]), false)  // Daftar kosong bukan syarat
  assert.equal(hasRealRequirements(['IT', 'Excel', 'Public Speaking']), false)  // Tiga tag pendek bukan syarat nyata
  assert.equal(hasRealRequirements(['IT', 'Minimal S1 Statistik atau Teknik Informatika']), true)  // Ada satu kalimat syarat panjang, jadi dianggap nyata
})

// Kelompok 4: `enrichJob`, yaitu melengkapi baris `jobs` di database dengan detail dari halaman. Memakai FakeDb sebagai pengganti Supabase.
// ---- enrichJob --------------------------------------------------------------------------------------------

const NOW = new Date('2026-11-20T08:00:00.000Z')  // Waktu tetap supaya `updated_at` bisa dibandingkan
// Pembuat baris `jobs` contoh dengan data minim (deskripsi pendek, syarat kosong, gaji kosong).
const job = (over: Record<string, any> = {}) => ({
  id: 'j1', title: 'Data Analyst', company: 'PT Uji', location: 'Jakarta', type: 'full-time', status: 'active',
  platform_source: 'jobstreet', external_url: JS_URL, description: 'Maintain facility\nBPJS', requirements: [],
  salary_min: null, salary_max: null, salary_currency: null, salary_period: null, ...over,
})
const seekFetch = () => fakeFetch({ [JS_URL]: html(seekHtml(SEEK_JOB)) })  // Fetch tiruan yang selalu menjawab halaman JobStreet contoh

// Perilaku: `enrichJob` melengkapi deskripsi, syarat, dan gaji yang kosong, mengisi `updated_at`, dan mengembalikan baris utuh.
// Padanan SQL: `UPDATE jobs SET description=..., requirements=..., salary_*=..., updated_at=... WHERE id='j1'`.
test('enrichJob: melengkapi deskripsi, syarat, dan gaji yang kosong; updated_at diisi; job utuh dikembalikan', async () => {
  const db = new FakeDb({ jobs: [job()] })  // Database tiruan berisi satu baris lowongan
  const { impl } = seekFetch()
  const r = await enrichJob(db as any, 'j1', { fetchImpl: impl, now: () => NOW })  // Jalankan enrichJob dengan fetch tiruan dan jam tetap
  assert.equal(r.status, 'ok')  // Status keseluruhan ok
  assert.equal(r.enriched, true)  // Ditandai berhasil diperkaya
  assert.equal(r.reason, 'detail lowongan diperbarui')  // Alasan dalam bahasa Indonesia
  assert.equal(r.job!.id, 'j1')  // Baris yang dikembalikan masih lowongan yang sama
  assert.equal(r.job!.title, 'Data Analyst')
  assert.match(r.job!.description, /Kami mencari Data Analyst/)  // Deskripsi diganti isi halaman yang lebih lengkap
  assert.equal(r.job!.requirements.length, 3)  // Tiga syarat tersimpan
  assert.equal(r.job!.salary_min, 9_000_000)  // Gaji minimum 9 juta
  assert.equal(r.job!.salary_max, 13_000_000)
  assert.equal(r.job!.salary_currency, 'IDR')
  assert.equal(r.job!.salary_period, 'month')
  assert.equal(r.job!.updated_at, NOW.toISOString())  // `updated_at` diisi dari jam tetap
  const stored = db.rows('jobs')[0]  // Ambil baris dari database tiruan untuk memastikan benar tersimpan
  assert.equal(stored.salary_min, 9_000_000)
  assert.equal(db.writes.filter((w) => w.op === 'update').length, 1)  // Tepat satu operasi update (bukan beberapa)
})

// Perilaku: gaji yang sudah ada tidak ditimpa, dan deskripsi panjang tidak diganti yang lebih pendek.
// Kenapa penting: data tulisan tangan atau hasil terdahulu yang lebih bagus tidak boleh rusak oleh scraping ulang.
test('enrichJob: gaji yang sudah ada tidak ditimpa; deskripsi lebih panjang tidak diganti yang lebih pendek', async () => {
  const longDesc = 'Deskripsi panjang tulis tangan. '.repeat(40) // > isi halaman, tetapi syarat masih kosong -> tetap diambil
  const db = new FakeDb({ jobs: [job({ description: longDesc, salary_min: 7_000_000, salary_max: 8_000_000, salary_currency: 'IDR', salary_period: 'month' })] })
  const r = await enrichJob(db as any, 'j1', { fetchImpl: seekFetch().impl, now: () => NOW })  // Perkaya baris yang punya gaji tapi syarat masih kosong
  assert.equal(r.enriched, true)  // Tetap ditandai diperkaya karena syarat baru terisi
  const stored = db.rows('jobs')[0]
  assert.equal(stored.description, longDesc, 'deskripsi lebih panjang dipertahankan')  // Deskripsi lama dipertahankan
  assert.equal(stored.salary_min, 7_000_000, 'gaji lama dipertahankan')  // Gaji lama dipertahankan
  assert.equal(stored.salary_max, 8_000_000)
  assert.equal(stored.requirements.length, 3)  // Syarat terisi dari halaman
  assert.deepEqual(Object.keys(db.writes.find((w) => w.op === 'update')!.payload).sort(), ['requirements', 'updated_at'])  // Hanya dua kolom yang ditulis: requirements dan updated_at
})

// Perilaku: baris yang sudah lengkap (deskripsi minimal 600 karakter dan syarat ada) hanya memicu satu fetch untuk cek ditutup, tanpa menulis.
test('enrichJob: sudah lengkap (deskripsi >= 600 dan syarat ada) -> satu fetch untuk cek tutup, tanpa tulis', async () => {
  const row = job({  // Baris lengkap
    description: 'x'.repeat(650),
    requirements: ['Minimal S1 Statistik atau Teknik Informatika', 'Menguasai SQL dan Python'],
  })
  const db = new FakeDb({ jobs: [row] })  // Database tiruan berisi baris lengkap
  const { impl, calls } = seekFetch()
  const r = await enrichJob(db as any, 'j1', { fetchImpl: impl })  // Perkaya dengan fetch tiruan
  assert.deepEqual({ enriched: r.enriched, reason: r.reason, status: r.status }, { enriched: false, reason: 'sudah lengkap', status: 'ok' })  // Tidak diperkaya, alasan "sudah lengkap", status ok
  assert.equal(r.job!.description.length, 650)  // Deskripsi tidak berubah
  assert.equal(calls.length, 1)  // Satu fetch (hanya untuk cek tutup)
  assert.equal(db.writes.length, 0)  // Tidak ada penulisan sama sekali

  // Situs yang tidak didukung: tetap "sudah lengkap" tanpa fetch.
  // Situs yang tidak didukung: tetap "sudah lengkap", tanpa fetch.
  const glints = new FakeDb({ jobs: [{ ...row, platform_source: 'glints', external_url: 'https://glints.com/id/opportunities/jobs/abc' }] })  // Baris platform Glints (tidak didukung)
  const g = seekFetch()
  assert.equal((await enrichJob(glints as any, 'j1', { fetchImpl: g.impl })).reason, 'sudah lengkap')  // Alasan sama, "sudah lengkap"
  assert.equal(g.calls.length, 0)  // Nol fetch
})

// Perilaku: `isClosedJobPage` hanya mengenali tanda tutup yang jelas dari JobStreet dan Dealls.
// Kenapa penting: salah menandai tutup membuat lowongan aktif hilang dari daftar pengguna.
test('isClosedJobPage: hanya tanda tutup yang jelas dari JobStreet dan Dealls', () => {
  assert.equal(isClosedJobPage('jobstreet', seekHtml({ ...SEEK_JOB, isExpired: true, status: 'Expired' })), true)  // isExpired true dan status Expired berarti tutup
  assert.equal(isClosedJobPage('jobstreet', seekHtml({ ...SEEK_JOB, status: 'Expired' })), true)  // Status Expired saja cukup
  assert.equal(isClosedJobPage('jobstreet', seekHtml({ ...SEEK_JOB, isExpired: false, status: 'Active' })), false)  // isExpired false dan status Active berarti buka
  assert.equal(isClosedJobPage('jobstreet', seekHtml(SEEK_JOB)), false)  // Tanpa tanda apa pun, dianggap buka
  assert.equal(isClosedJobPage('jobstreet', '<html>kosong</html>'), false)  // Halaman tanpa data dianggap buka
  const dl = (node: Record<string, any>) => deallsNextHtml({ requirements: '<ul><li>Teliti</li></ul>', ...node })  // Pembuat halaman Dealls untuk kasus tutup
  assert.equal(isClosedJobPage('dealls', dl({ closed: true, status: 'active' })), true)  // closed true berarti tutup
  assert.equal(isClosedJobPage('dealls', dl({ closed: false, status: 'closed' })), true)  // status closed berarti tutup
  assert.equal(isClosedJobPage('dealls', dl({ closed: false, status: 'active' })), false)  // closed false dan status active berarti buka
  assert.equal(isClosedJobPage('dealls', dl({})), false)  // Tanpa tanda, buka
  assert.equal(isClosedJobPage('glints', seekHtml({ ...SEEK_JOB, isExpired: true })), false)  // Platform lain (Glints) tidak dinilai
})

// Perilaku: lowongan tutup di situs asal (404 atau halaman Expired) menjadi status `closed`, hanya kolom status dan updated_at yang ditulis.
// Padanan SQL: `UPDATE jobs SET status='closed', updated_at=... WHERE id='j1'`.
test('enrichJob: lowongan ditutup di situs asal (404 atau halaman Expired) -> status closed, hanya kolom status dan updated_at', async () => {
  const cases: Array<[string, Record<string, any>, typeof fetch]> = [  // Empat skenario: 404, Expired JobStreet, lengkap tapi Expired, Dealls closed
    ['404', job(), fakeFetch({ [JS_URL]: html('', 404) }).impl],
    ['JobStreet Expired', job(), fakeFetch({ [JS_URL]: html(seekHtml({ ...SEEK_JOB, isExpired: true, status: 'Expired' })) }).impl],
    ['lengkap tapi Expired', job({ description: 'x'.repeat(650), requirements: ['Minimal S1 Statistik atau Teknik Informatika', 'Menguasai SQL dan Python'] }),
      fakeFetch({ [JS_URL]: html(seekHtml({ ...SEEK_JOB, isExpired: true })) }).impl],
    ['Dealls closed', job({ platform_source: 'dealls', external_url: DL_URL }),
      fakeFetch({ [DL_URL]: html(deallsNextHtml({ requirements: '<ul><li>Teliti</li></ul>', closed: true, status: 'closed' })) }).impl],
  ]
  for (const [name, row, f] of cases) {  // Jalankan tiap skenario
    const db = new FakeDb({ jobs: [row] })  // Database tiruan baru untuk tiap skenario
    const r = await enrichJob(db as any, 'j1', { fetchImpl: f, now: () => NOW })  // Panggil enrichJob
    assert.deepEqual({ status: r.status, enriched: r.enriched, reason: r.reason }, { status: 'ok', enriched: false, reason: 'lowongan sudah ditutup di situs asal' }, name)  // Tidak diperkaya, alasan baku, status ok
    assert.equal(r.job!.status, 'closed', name)  // Baris hasil berstatus closed
    assert.equal(db.rows('jobs')[0].status, 'closed', name)  // Database juga berstatus closed
    const updates = db.writes.filter((w) => w.op === 'update')  // Ambil operasi update
    assert.equal(updates.length, 1, name)  // Hanya satu update
    assert.deepEqual(updates[0].payload, { status: 'closed', updated_at: NOW.toISOString() }, name)  // Payload hanya status dan updated_at, kolom lain tidak disentuh
  }
})

// Perilaku: baris yang sudah `closed` tidak memicu fetch maupun tulis.
test('enrichJob: baris yang sudah closed -> tanpa fetch, tanpa tulis', async () => {
  const db = new FakeDb({ jobs: [job({ status: 'closed' })] })  // Baris sudah ditutup
  const { impl, calls } = seekFetch()
  const r = await enrichJob(db as any, 'j1', { fetchImpl: impl })  // Jalankan enrichJob
  assert.equal(r.reason, 'lowongan sudah ditutup di situs asal')  // Alasan tetap lowongan ditutup
  assert.equal(r.job!.status, 'closed')  // Status tetap closed
  assert.equal(calls.length, 0)  // Tidak ada fetch
  assert.equal(db.writes.length, 0)  // Tidak ada tulis
})

// Perilaku: daftar tag skill Dealls diganti butir syarat dari halaman; tag baru dipakai sebagai syarat bila halaman tak punya judul syarat.
test('enrichJob: daftar tag (skill Dealls) diganti butir syarat dari halaman; tag dipakai bila halaman tak punya judul syarat', async () => {
  const db = new FakeDb({ jobs: [job({ id: 'j2', platform_source: 'dealls', external_url: DL_URL, requirements: ['IT', 'Excel'] })] })  // Baris Dealls dengan tag pendek sebagai syarat
  const r = await enrichJob(db as any, 'j2', { fetchImpl: fakeFetch({ [DL_URL]: html(deallsHtml(deallsLd())) }).impl, now: () => NOW })  // Perkaya dari halaman JSON-LD
  assert.equal(r.enriched, true)  // Diperkaya
  assert.deepEqual(r.job!.requirements, ['Fresh graduate semua jurusan', 'Teliti dan mampu bekerja dalam tim'])  // Syarat tag diganti butir syarat sungguhan
  assert.equal(r.job!.salary_min, 2_800_000)  // Gaji ikut terisi

  const noHeading = deallsLd({ description: '<p>Mengelola administrasi harian kantor dengan teliti dan rapi setiap hari.</p>' })  // Deskripsi tanpa judul syarat
  const db2 = new FakeDb({ jobs: [job({ id: 'j3', platform_source: 'dealls', external_url: DL_URL, description: 'Admin Staff — PT Uji' })] })  // Baris Dealls dengan deskripsi pendek dan syarat kosong
  const r2 = await enrichJob(db2 as any, 'j3', { fetchImpl: fakeFetch({ [DL_URL]: html(deallsHtml(deallsLd(noHeading))) }).impl, now: () => NOW })  // Perkaya
  assert.deepEqual(r2.job!.requirements, ['Excel', 'Komunikasi'], 'skills menjadi syarat hanya bila syarat masih kosong')  // Skills menjadi syarat hanya bila syarat masih kosong
})

// Perilaku: bila tidak ada data yang lebih baik, `enrichJob` mengembalikan enriched false dan tidak menulis ulang.
test('enrichJob: tidak ada yang lebih baik -> enriched false, tanpa tulis', async () => {
  const db = new FakeDb({ jobs: [job()] })  // Baris contoh
  const { impl } = seekFetch()
  await enrichJob(db as any, 'j1', { fetchImpl: impl, now: () => NOW })  // Perkaya pertama kali
  const writes = db.writes.length  // Catat jumlah tulis
  const again = await enrichJob(db as any, 'j1', { fetchImpl: impl, now: () => NOW })  // Perkaya kedua kali
  assert.equal(again.enriched, false)  // Tidak diperkaya lagi
  assert.equal(again.reason, 'tidak ada data baru')  // Alasan "tidak ada data baru"
  assert.equal(db.writes.length, writes)  // Jumlah tulis tidak bertambah
})

// Perilaku: alasan kegagalan berbahasa Indonesia dan `enrichJob` tidak pernah melempar galat ke pemanggil.
// Kenapa penting: worker dan route memakai alasan itu untuk pesan ke pengguna, dan galat tak tertangkap bisa menjatuhkan proses.
test('enrichJob: alasan kegagalan berbahasa Indonesia; tidak pernah melempar', async () => {
  const run = async (row: Record<string, any>, f: typeof fetch) =>  // Pembantu: jalankan enrichJob pada satu baris
    enrichJob(new FakeDb({ jobs: [row] }) as any, row.id, { fetchImpl: f })

  const glints = await run(job({ platform_source: 'glints', external_url: 'https://glints.com/id/opportunities/jobs/abc' }), seekFetch().impl)  // Platform tidak didukung
  assert.equal(glints.reason, 'situs tidak didukung')  // Alasan "situs tidak didukung"
  assert.equal(glints.enriched, false)  // Tidak diperkaya
  assert.equal(glints.status, 'ok')  // Status tetap ok (bukan error)

  const noUrl = await run(job({ external_url: null }), seekFetch().impl)  // Tanpa URL
  assert.equal(noUrl.reason, 'situs tidak didukung')  // Alasan sama

  const gone = await run(job(), fakeFetch({ [JS_URL]: html('', 404) }).impl)  // Halaman 404
  assert.equal(gone.reason, 'lowongan sudah ditutup di situs asal')  // Alasan lowongan ditutup

  const empty = await run(job(), fakeFetch({ [JS_URL]: html('<html>kosong</html>') }).impl)  // Halaman kosong
  assert.equal(empty.reason, 'detail tidak ditemukan')  // Alasan "detail tidak ditemukan"

  const down = await run(job(), fakeFetch({ [JS_URL]: html('x', 503) }).impl)  // Server 503
  assert.equal(down.reason, 'gagal mengambil detail')  // Alasan gagal mengambil detail

  const boom = await run(job(), (async () => {  // Fetch yang melempar galat jaringan
    throw new Error('ECONNRESET')
  }) as unknown as typeof fetch)
  assert.equal(boom.reason, 'gagal mengambil detail')  // Tidak melempar, alasan gagal mengambil detail
  assert.equal(boom.enriched, false)  // Tidak diperkaya
  assert.equal(boom.job!.id, 'j1', 'baris tetap dikembalikan')  // Baris tetap dikembalikan
})

// Perilaku: lowongan tidak ada menghasilkan `not_found`, galat DB menghasilkan `error`, dan gagal simpan menghasilkan enriched false.
test('enrichJob: lowongan tidak ada -> not_found; galat DB -> error; gagal simpan -> enriched false', async () => {
  const miss = await enrichJob(new FakeDb({ jobs: [] }) as any, 'nope', { fetchImpl: seekFetch().impl })  // Database kosong
  assert.deepEqual({ status: miss.status, job: miss.job, enriched: miss.enriched }, { status: 'not_found', job: null, enriched: false })  // Status not_found, job null

  const broken = new FakeDb({ jobs: [job()] })  // Database yang sengaja gagal saat select
  broken.failOn('jobs', 'select')  // Paksa select ke tabel jobs gagal
  const err = await enrichJob(broken as any, 'j1', { fetchImpl: seekFetch().impl })
  assert.equal(err.status, 'error')  // Status error
  assert.equal(err.job, null)  // job null

  const noSave = new FakeDb({ jobs: [job()] })  // Database yang gagal saat update
  noSave.failOn('jobs', 'update')  // Paksa update gagal
  const saved = await enrichJob(noSave as any, 'j1', { fetchImpl: seekFetch().impl })
  assert.equal(saved.status, 'ok')  // Fetch berhasil tapi simpan gagal, status tetap ok
  assert.equal(saved.enriched, false)  // Tidak diperkaya
  assert.equal(saved.reason, 'gagal menyimpan detail')  // Alasan "gagal menyimpan detail"
  assert.equal(noSave.rows('jobs')[0].salary_min, null)  // Data di database tidak berubah
})
