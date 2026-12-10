// Tes unit untuk services/off-portal-extract.ts dan off-portal-ingest.service.ts: teks caption yang disalin dari halaman X (Twitter) menjadi daftar kandidat lowongan.
// Jenis: unit murni dengan teks sintetis (tanpa jaringan dan tanpa database). Jalankan: npx tsx --test tests/off-portal-copied-text.test.ts
// Konsep: tiga bentuk salinan teks yang sama (rapi, satu baris, terpecah per baris) wajib menghasilkan kandidat yang sama persis.
// Padanan Laravel: unit test parser dengan data provider (@dataProvider) yang memberi beberapa bentuk masukan untuk satu hasil yang diharapkan.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import { normalizeCopiedPostText, splitCompanyBlocks } from '../services/off-portal-extract.js'  // normalisasi teks salinan dan pemecah blok per perusahaan
import { parseOffPortalPosting, type OffPortalParseResult } from '../services/off-portal-ingest.service.js'  // parser lowongan off-portal (aturan, tanpa AI) dan tipe hasilnya

const NOW = new Date('2026-11-27T12:00:00Z')  // waktu tetap supaya tanggal dan umur postingan stabil

/**
 * Temuan production 27 Nov 2026: caption yang disalin dari halaman web X memecah teks di setiap mention dan tautan, karena
 * keduanya dirender sebagai elemen link. "1. @wirexapp" menjadi "1. " / "@wirexapp", dan "apply: https://t.co/x" menjadi
 * "apply: " / "https://t.co/x". Hasilnya 8 kandidat yang semuanya tercatat wirexapp. Tiga bentuk di bawah (rapi, satu baris,
 * terpecah) harus menghasilkan kandidat yang sama.
 */
const HEADER = '23 CRYPTO CARD PROJECTS. 100+ JOB OPPORTUNITIES.'  // judul postingan, muncul di semua bentuk

// Fixture 1: bentuk rapi, satu perusahaan per butir dengan baris roles, location, apply.
const TIDY = [
  HEADER,
  '',
  '1. @wirexapp',  // perusahaan 1: wirexapp
  '- roles: Product, Engineering, Compliance, Commercial, Operations',  // posisi dipisah koma jadi beberapa kandidat
  '- location: Remote / Global',  // lokasi
  '- apply: https://t.co/72KMn8tXzJ',  // tautan pendek t.co
  '',
  '2. @KASTxyz',  // perusahaan 2: KASTxyz
  '- roles: Product, Engineering, Legal, Sales',
  '- location: Global / Remote / US / Europe',
  '- apply: https://t.co/qBt13FOKRu',
  '',
  '3. @RedotPay',  // perusahaan 3: RedotPay
  '- roles: Card Product Manager, Backend Engineer',
  '- location: Hong Kong / Remote',
  '- apply: https://t.co/abcDEF123',
].join('\n')  // gabung baris jadi satu teks

// Fixture 2: semua isi dipadatkan jadi satu baris (salinan tanpa pemisah baris).
const ONE_LINE = `${HEADER}  1. @wirexapp - roles: Product, Engineering, Compliance, Commercial, Operations - location: Remote / Global - apply: https://t.co/72KMn8tXzJ  2. @KASTxyz - roles: Product, Engineering, Legal, Sales - location: Global / Remote / US / Europe - apply: https://t.co/qBt13FOKRu  3. @RedotPay - roles: Card Product Manager, Backend Engineer - location: Hong Kong / Remote - apply: https://t.co/abcDEF123`

/** Bentuk salinan asli: nomor, akun, dan tautan masing-masing di baris sendiri, dengan spasi sisa di ujung "1. " dan "apply: ". */
// Fixture 3: bentuk salinan asli X: nomor, akun, dan tautan masing-masing di barisnya sendiri, dengan baris kosong sisipan.
const SPLIT = [
  HEADER,
  '',
  '1. ',  // nomor butir terpisah dari akun
  '@wirexapp',  // akun di baris sendiri
  '',
  '- roles: Product, Engineering, Compliance, Commercial, Operations',
  '- location: Remote / Global',
  '- apply: ',  // label apply terpisah dari tautannya
  'https://t.co/72KMn8tXzJ',  // tautan di baris sendiri
  '',
  '',
  '2. ',  // butir 2
  '@KASTxyz',  // akun KASTxyz
  '',
  '- roles: Product, Engineering, Legal, Sales',
  '- location: Global / Remote / US / Europe',
  '- apply: ',
  'https://t.co/qBt13FOKRu',
  '',
  '',
  '3. ',  // butir 3
  '@RedotPay',  // akun RedotPay
  '',
  '- roles: Card Product Manager, Backend Engineer',
  '- location: Hong Kong / Remote',
  '- apply: ',  // label apply
  'https://t.co/abcDEF123',  // tautan
  '',
].join('\n')

// Hasil yang diharapkan: [perusahaan, posisi, lokasi, tautan melamar] untuk 11 kandidat, urut dari atas.
const EXPECTED: Array<[company: string, title: string, location: string, applyUrl: string]> = [
  ['wirexapp', 'Product', 'Remote / Global', 'https://t.co/72KMn8tXzJ'],  // satu baris per posisi
  ['wirexapp', 'Engineering', 'Remote / Global', 'https://t.co/72KMn8tXzJ'],
  ['wirexapp', 'Compliance', 'Remote / Global', 'https://t.co/72KMn8tXzJ'],
  ['wirexapp', 'Commercial', 'Remote / Global', 'https://t.co/72KMn8tXzJ'],
  ['wirexapp', 'Operations', 'Remote / Global', 'https://t.co/72KMn8tXzJ'],
  ['KASTxyz', 'Product', 'Global / Remote / US / Europe', 'https://t.co/qBt13FOKRu'],  // KASTxyz mulai
  ['KASTxyz', 'Engineering', 'Global / Remote / US / Europe', 'https://t.co/qBt13FOKRu'],
  ['KASTxyz', 'Legal', 'Global / Remote / US / Europe', 'https://t.co/qBt13FOKRu'],
  ['KASTxyz', 'Sales', 'Global / Remote / US / Europe', 'https://t.co/qBt13FOKRu'],
  ['RedotPay', 'Card Product Manager', 'Hong Kong / Remote', 'https://t.co/abcDEF123'],  // RedotPay mulai
  ['RedotPay', 'Backend Engineer', 'Hong Kong / Remote', 'https://t.co/abcDEF123'],
]

// Pembantu: ratakan hasil parse jadi [perusahaan, judul, lokasi, tautan] agar bisa dibandingkan dengan EXPECTED.
const rows = (res: OffPortalParseResult) => res.jobs.map((j) => [j.company, j.title, j.location, j.applyUrl])

// Pembantu: jalankan parser aturan pada teks mentah bertipe caption off-portal, dengan waktu tetap NOW.
function parse(rawText: string): OffPortalParseResult {
  return parseOffPortalPosting({ rawText, sourceType: 'off_portal_caption' }, NOW)  // panggilan ke parser
}

// Tes berulang: tiga bentuk teks yang sama dijalankan lewat satu test yang sama.
for (const [name, text] of [
  ['bentuk rapi', TIDY],  // bentuk 1
  ['bentuk satu baris', ONE_LINE],  // bentuk 2
  ['nomor, akun, dan tautan terpecah per baris', SPLIT],  // bentuk 3
] as const) {
  // Perilaku: bentuk apa pun menghasilkan 11 kandidat (wirexapp 5, KASTxyz 4, RedotPay 2) lengkap lokasi dan tautan, tanpa kandidat salah perusahaan.
  test(`salinan X (${name}): 11 kandidat, wirexapp 5, KASTxyz 4, RedotPay 2, lengkap dengan lokasi dan tautan`, () => {
    const res = parse(text)  // parse teks
    assert.deepEqual(rows(res), EXPECTED)  // 11 kandidat sama dengan EXPECTED
    assert.equal(res.needsCaption, false)  // tidak butuh caption tambahan
    assert.deepEqual(res.warnings, [])  // tidak ada peringatan
    const perCompany = new Map<string, number>()  // penghitung kandidat per perusahaan
    for (const job of res.jobs) perCompany.set(job.company, (perCompany.get(job.company) ?? 0) + 1)  // hitung per perusahaan
    assert.deepEqual([...perCompany], [['wirexapp', 5], ['KASTxyz', 4], ['RedotPay', 2]])  // jumlah per perusahaan benar
    for (const job of res.jobs) {  // periksa tiap kandidat
      assert.deepEqual(job.unreadFields, [], `${job.company} ${job.title}`)  // tidak ada bidang yang gagal dibaca
      assert.equal(job.extraction, 'rules')  // diekstrak oleh aturan, bukan AI
    }
  })
}

// Perilaku: salinan terpecah menjadi teks yang sama dengan bentuk rapi sampai deskripsi tiap kandidat; deskripsi tidak bocor ke perusahaan lain.
test('salinan terpecah menjadi teks yang sama dengan bentuk rapi, sampai deskripsi tiap kandidat', () => {
  assert.deepEqual(  // deskripsi versi terpecah
    parse(SPLIT).jobs.map((j) => j.description),
    parse(TIDY).jobs.map((j) => j.description),  // sama dengan deskripsi versi rapi
  )
  assert.equal(splitCompanyBlocks(normalizeCopiedPostText(SPLIT))?.length, 3)  // tepat 3 blok perusahaan
  for (const job of parse(SPLIT).jobs) {  // tiap kandidat
    const others = ['wirexapp', 'KASTxyz', 'RedotPay'].filter((c) => c !== job.company)  // nama perusahaan lain
    for (const other of others) assert.doesNotMatch(job.description, new RegExp(other, 'i'), `${job.company} memuat ${other}`)  // tidak muncul di deskripsi kandidat ini
  }
})

// Perilaku: normalisasi tidak mengubah bentuk rapi dan satu baris, dan idempoten (dua kali sama dengan sekali) untuk salinan terpecah.
test('normalisasi: bentuk rapi dan satu baris tidak berubah, idempoten untuk salinan terpecah', () => {
  assert.equal(normalizeCopiedPostText(TIDY), TIDY)  // rapi tidak berubah
  assert.equal(normalizeCopiedPostText(ONE_LINE), ONE_LINE)  // satu baris tidak berubah
  const once = normalizeCopiedPostText(SPLIT)  // normalisasi pertama
  assert.equal(normalizeCopiedPostText(once), once)  // normalisasi kedua tidak mengubah lagi
  assert.ok(once.includes('1. @wirexapp\n- roles:'))  // nomor dan akun tersambung
  assert.ok(once.includes('- apply: https://t.co/qBt13FOKRu'))  // label apply menyambung ke tautan
})

// Perilaku: teks biasa, CRLF, dan string kosong dikembalikan apa adanya.
test('normalisasi: teks biasa, CRLF, dan kosong dikembalikan apa adanya', () => {
  const plain = 'Lowongan Admin\r\nPT Maju Jaya\r\nposisi: Admin\r\napply: https://maju.example/jobs\r\n'  // teks lowongan biasa berpemisah CRLF
  assert.equal(normalizeCopiedPostText(plain), plain)  // tidak berubah
  assert.equal(normalizeCopiedPostText(''), '')  // kosong tetap kosong
})

// Perilaku: varian penomoran "1)", akun di baris kosong terpisah, dan label link: dan daftar: dikenali.
test('salinan X: varian penomoran "1)", akun di baris kosong terpisah, dan label link: dan daftar: kosong', () => {
  const text = [  // teks dengan varian penulisan
    HEADER,
    '1) ',  // penomoran dengan kurung
    '',
    '',
    '@wirexapp',
    'roles: Product, Engineering',
    'location: Remote',
    'link: ',  // label "link:"
    '',
    'https://t.co/72KMn8tXzJ',
    '',
    '2) ',  // butir 2
    '@KASTxyz',
    'roles: Legal',
    'location: Global',
    'daftar: ',  // label "daftar:"
    'kast.xyz/en/careers',
  ].join('\n')
  assert.deepEqual(rows(parse(text)), [  // tiga kandidat
    ['wirexapp', 'Product', 'Remote', 'https://t.co/72KMn8tXzJ'],  // wirexapp Product
    ['wirexapp', 'Engineering', 'Remote', 'https://t.co/72KMn8tXzJ'],  // wirexapp Engineering
    ['KASTxyz', 'Legal', 'Global', 'https://kast.xyz/en/careers'],  // tautan tanpa skema diberi https
  ])
})

// Perilaku: kunci tanpa tanda "-" dan butir bernama tanpa akun (nomor lalu nama perusahaan) tetap terbaca.
test('salinan X: tanpa tanda "-" di depan kunci dan butir bernama tanpa akun ("N." lalu Kraken) tetap satu blok sendiri', () => {
  const text = ['1. ', 'Kraken', '', 'roles: Security Engineer', 'apply: ', 'kraken.com/careers', '', '2. ', 'Bitpanda', 'roles: Senior Backend Engineer', 'apply: bitpanda.com/careers'].join('\n')
  assert.deepEqual(rows(parse(text)), [  // dua kandidat
    ['Kraken', 'Security Engineer', 'Indonesia', 'https://kraken.com/careers'],  // Kraken
    ['Bitpanda', 'Senior Backend Engineer', 'Indonesia', 'https://bitpanda.com/careers'],  // Bitpanda
  ])
})

// Fixture: kepala penulis dan ekor derau halaman X (nama tampilan, akun, tanggal, tombol).
const AUTHOR_HEADER = ['Crypto Jobs Daily', '@cryptojobsdaily', '·', 'Nov 27']
const NOISE_FOOTER = ['Show more', 'Translate post', '5:03 PM · Nov 27, 2026 · 12.3K Views', '12', '34', '1.2K', '5.6K']  // derau di akhir

// Perilaku: nama tampilan, akun penulis, "Show more", "Translate post", tanggal, dan hitungan tayangan dibuang; penulis tidak jadi perusahaan.
test('salinan X: nama tampilan, @akun penulis, "Show more", "Translate post", tanggal, dan hitungan views bukan perusahaan', () => {
  const text = [...AUTHOR_HEADER, ...SPLIT.split('\n'), ...NOISE_FOOTER].join('\n')  // gabung kepala + isi terpecah + ekor
  const res = parse(text)  // parse
  assert.deepEqual(rows(res), EXPECTED)  // hasil tetap EXPECTED
  assert.equal(res.jobs.some((j) => /cryptojobsdaily|Crypto Jobs Daily/i.test(`${j.company} ${j.title} ${j.description}`)), false)  // tidak ada kandidat bernama penulis
  for (const job of res.jobs) assert.doesNotMatch(job.description, /Show more|Translate|Views|12\.3K|5\.6K/)  // deskripsi bersih dari derau
  const last = res.jobs[res.jobs.length - 1]  // kandidat terakhir
  assert.equal(last.company, 'RedotPay')  // perusahaan RedotPay
  assert.match(last.description, /abcDEF123$/)  // deskripsi berakhir di tautan
})

// Perilaku: kepala penulis sebaris ("Nama @akun · 2h") dan akun dengan waktu relatif di baris sendiri tetap dibuang.
test('salinan X: kepala penulis sebaris ("Nama @akun · 2h") dan akun dengan waktu relatif di baris terpisah', () => {
  const body = TIDY.split('\n')  // badan teks rapi
  assert.deepEqual(rows(parse(['Crypto Jobs Daily @cryptojobsdaily · 2h', ...body].join('\n'))), EXPECTED)  // kepala sebaris
  assert.deepEqual(rows(parse(['Crypto Jobs Daily', 'Verified account', '@cryptojobsdaily', '· 2h', ...body].join('\n'))), EXPECTED)  // akun terverifikasi dan waktu terpisah
  assert.deepEqual(rows(parse(['Crypto Jobs Daily', '@cryptojobsdaily', '·', '45m', ...body].join('\n'))), EXPECTED)  // waktu menit
  assert.deepEqual(rows(parse(['Kripto Harian', '@kriptoharian', '·', '27 Nov 2026', ...body].join('\n'))), EXPECTED)  // tanggal bahasa Indonesia
})

// Perilaku: hitungan dan labelnya yang terpisah baris ("12.3K" lalu "Views") dibuang berpasangan.
test('salinan X: hitungan dan labelnya terpisah baris ("12.3K" lalu "Views") dibuang berpasangan, termasuk sisa tombol Indonesia', () => {
  const text = [...TIDY.split('\n'), 'Tampilkan selengkapnya', 'Terjemahkan postingan', '12.3K', 'Views', '5', 'Reposts', '40', 'Likes', 'Read 7 replies'].join('\n')  // teks rapi + derau tayangan
  const res = parse(text)  // parse
  assert.deepEqual(rows(res), EXPECTED)  // hasil tetap EXPECTED
  for (const job of res.jobs) assert.doesNotMatch(job.description, /Tampilkan|Terjemahkan|Views|Reposts|Likes|replies/)  // deskripsi bebas derau
})

// Perilaku: lowongan satu perusahaan dengan kepala penulis dan tautan terpecah; penulis tidak jadi nama perusahaan.
test('salinan X: lowongan satu perusahaan dengan kepala penulis dan tautan terpecah, penulis tidak dianggap perusahaan', () => {
  const text = ['Wirex', '@wirexapp', '· 2h', 'We are hiring!', 'roles: Product, Engineering', 'location: Remote', 'apply: ', 'https://wirexapp.com/careers', '1.2K Views'].join('\n')
  const res = parse(text)  // parse
  assert.deepEqual(  // periksa judul, lokasi, tautan
    res.jobs.map((j) => [j.title, j.location, j.applyUrl]),
    [
      ['Product', 'Remote', 'https://wirexapp.com/careers'],  // Product
      ['Engineering', 'Remote', 'https://wirexapp.com/careers'],  // Engineering
    ],
  )
  for (const job of res.jobs) {  // tiap kandidat
    assert.doesNotMatch(job.description, /@wirexapp|Views|· 2h/)  // deskripsi bebas akun dan tayangan
    assert.notEqual(job.company, '@wirexapp')  // perusahaan bukan @akun
  }
})

// Perilaku: normalisasi tidak menyentuh teks biasa yang mirip ("Nama" lalu "@akun" tanpa penanda waktu).
test('normalisasi tidak menyentuh teks biasa yang mirip: "Nama" lalu "@akun" tanpa penanda waktu tetap isi lowongan', () => {
  const text = ['Acme', '@acme', 'roles: Backend Engineer', 'location: Remote', 'apply: acme.com/jobs'].join('\n')  // teks mirip kepala penulis
  assert.equal(normalizeCopiedPostText(text), text)  // tidak berubah
  const res = parse(text)  // parse
  assert.deepEqual(rows(res), [['acme', 'Backend Engineer', 'Remote', 'https://acme.com/jobs']])  // tetap terbaca sebagai lowongan Acme
})

// Perilaku: angka di akhir caption biasa dan "N." lepas tanpa lanjutan tidak dibuang atau digabung.
test('normalisasi tidak membuang angka di akhir caption biasa, dan "N." lepas tanpa lanjutan tidak disambung', () => {
  const trailing = 'Dibutuhkan Admin di Sleman. Kuota\n10'  // angka di akhir
  assert.equal(normalizeCopiedPostText(trailing), trailing)  // tidak berubah
  const lone = ['Posisi:', '3.', 'roles: Admin'].join('\n')  // nomor lepas
  assert.equal(normalizeCopiedPostText(lone), lone)  // tidak berubah
})

// Perilaku: daftar posisi bernomor yang terputus ("1." lalu "Admin") tetap daftar posisi biasa, bukan blok perusahaan.
test('daftar posisi bernomor yang terputus ("1." lalu "Admin") tetap daftar posisi biasa, bukan tempelan multi-perusahaan', () => {
  const text = ['Posisi:', '1.', 'Admin', '2.', 'Kasir', 'Lokasi: Sleman'].join('\n')  // daftar posisi bernomor
  assert.equal(normalizeCopiedPostText(text), ['Posisi:', '1. Admin', '2. Kasir', 'Lokasi: Sleman'].join('\n'))  // hasil digabung per butir
  assert.equal(splitCompanyBlocks(normalizeCopiedPostText(text)), null)  // bukan blok perusahaan
  assert.deepEqual(  // parse
    parse(text).jobs.map((j) => [j.title, j.location]),  // dua kandidat, lokasi Sleman
    [
      ['Admin', 'Sleman'],  // Admin
      ['Kasir', 'Sleman'],  // Kasir
    ],
  )
})
