// Tes unit untuk services/off-portal-ingest.service.ts, off-portal-extract.ts, dan off-portal-save.service.ts: satu utas X berisi banyak perusahaan harus jadi kandidat per perusahaan.
// Jenis: unit murni dengan teks sintetis; database simpan dipalsukan dengan objek kecil. Jalankan: npx tsx --test tests/off-portal-multi-company.test.ts
// Bug yang dicegah: dulu judul KASTxyz dan RedotPay ikut tertempel ke wirexapp, karena seluruh utas dibaca sebagai satu perusahaan.
// Padanan Laravel: unit test parser dengan satu fixture besar, plus mock Eloquent/DB::table untuk jalur simpan.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
// Konstanta batas kandidat, parser aturan, parser dengan cadangan AI, tipe hasil:
import {
  MAX_OFF_PORTAL_CANDIDATES,  // batas jumlah kandidat per tempelan (50)
  parseOffPortalPosting,  // parser aturan murni
  parseOffPortalPostingWithAi,  // parser dengan cadangan AI
  type OffPortalParseResult,
} from '../services/off-portal-ingest.service.js'
import { savePrivateOffPortalJobs } from '../services/off-portal-save.service.js'  // penyimpan lowongan pribadi dari hasil parse
import { splitCompanyBlocks } from '../services/off-portal-extract.js'  // pemecah teks menjadi blok per perusahaan

const NOW = new Date('2026-11-27T12:00:00Z')  // waktu tetap

/**
 * Temuan E2E production 27 Nov 2026: utas X "23 CRYPTO CARD PROJECTS" hanya menghasilkan 8 kandidat, semuanya atas nama
 * wirexapp, dan judul KASTxyz serta RedotPay ikut tertempel ke wirexapp. Tiga baris pertama mengikuti laporan (akun, daftar
 * posisi, lokasi, dan tautan tanpa skema). Isi `roles` RedotPay dan baris 4 sampai 5 hanya contoh bentuk, bukan data nyata.
 */
// Fixture utas: lima butir bernomor, tiap butir satu perusahaan dengan roles, location, apply sebaris.
const THREAD_LINES = [
  '1. @wirexapp - roles: Product, Engineering, Compliance, Commercial, Operations - location: Remote / Global - apply: wirexapp.com/company/career',  // butir 1: akun X dan banyak posisi
  '2. @KASTxyz - roles: Product, Engineering, Legal, Sales - location: Global / Remote / US / Europe - apply: kast.xyz/en/careers',
  '3. @RedotPay - roles: Card Product Manager, Backend Engineer, Compliance Analyst - location: Hong Kong / Remote - apply: redotpay.com/careers',
  '4. Kraken / @Krak - roles: Security Engineer - location: Remote / Global - apply: https://jobs.lever.co/kraken/1',  // butir 4: nama perusahaan dan akun dipisah garis miring
  '5. Bitpanda - roles: Senior Backend Engineer - location: Europe / Remote - apply: bitpanda.com/careers',  // butir 5: perusahaan tanpa akun
]
const THREAD_HEADER = '23 CRYPTO CARD PROJECTS. 100+ JOB OPPORTUNITIES.'  // kepala utas yang bukan perusahaan
const THREAD = [THREAD_HEADER, ...THREAD_LINES].join('\n')  // utas utuh: kepala + butir

// Hasil yang diharapkan: 14 kandidat [perusahaan, posisi, lokasi, tautan melamar], satu baris per posisi.
const EXPECTED: Array<[company: string, title: string, location: string, applyUrl: string]> = [
  ['wirexapp', 'Product', 'Remote / Global', 'https://wirexapp.com/company/career'],  // lima posisi wirexapp
  ['wirexapp', 'Engineering', 'Remote / Global', 'https://wirexapp.com/company/career'],
  ['wirexapp', 'Compliance', 'Remote / Global', 'https://wirexapp.com/company/career'],
  ['wirexapp', 'Commercial', 'Remote / Global', 'https://wirexapp.com/company/career'],
  ['wirexapp', 'Operations', 'Remote / Global', 'https://wirexapp.com/company/career'],
  ['KASTxyz', 'Product', 'Global / Remote / US / Europe', 'https://kast.xyz/en/careers'],  // empat posisi KASTxyz
  ['KASTxyz', 'Engineering', 'Global / Remote / US / Europe', 'https://kast.xyz/en/careers'],
  ['KASTxyz', 'Legal', 'Global / Remote / US / Europe', 'https://kast.xyz/en/careers'],
  ['KASTxyz', 'Sales', 'Global / Remote / US / Europe', 'https://kast.xyz/en/careers'],
  ['RedotPay', 'Card Product Manager', 'Hong Kong / Remote', 'https://redotpay.com/careers'],  // tiga posisi RedotPay
  ['RedotPay', 'Backend Engineer', 'Hong Kong / Remote', 'https://redotpay.com/careers'],
  ['RedotPay', 'Compliance Analyst', 'Hong Kong / Remote', 'https://redotpay.com/careers'],
  ['Kraken', 'Security Engineer', 'Remote / Global', 'https://jobs.lever.co/kraken/1'],  // satu posisi Kraken
  ['Bitpanda', 'Senior Backend Engineer', 'Europe / Remote', 'https://bitpanda.com/careers'],  // satu posisi Bitpanda
]

// Pembantu: ratakan hasil parse jadi [perusahaan, judul, lokasi, tautan].
const rows = (res: OffPortalParseResult) => res.jobs.map((j) => [j.company, j.title, j.location, j.applyUrl])

// Pembantu: jalankan parser aturan pada teks mentah bertipe caption off-portal.
function parse(rawText: string): OffPortalParseResult {
  return parseOffPortalPosting({ rawText, sourceType: 'off_portal_caption' }, NOW)
}

// Perilaku: tiap butir bernomor jadi kelompok perusahaan sendiri dengan posisi, lokasi, dan tautan yang benar.
test('multi-perusahaan: tiap butir bernomor menjadi kelompok sendiri dengan perusahaan, posisi, lokasi, dan tautannya sendiri', () => {
  const res = parse(THREAD)  // parse utas utuh
  assert.deepEqual(rows(res), EXPECTED)  // 14 kandidat sama dengan harapan
  assert.equal(res.needsCaption, false)  // tidak perlu caption tambahan
  assert.deepEqual(res.warnings, [])  // tanpa peringatan
  for (const job of res.jobs) {  // periksa tiap kandidat
    assert.deepEqual(job.unreadFields, [], `${job.company} ${job.title}`)  // tidak ada bidang yang gagal dibaca
    assert.equal(job.extraction, 'rules')  // diekstrak oleh aturan
    assert.doesNotMatch(job.company, /@/)  // nama perusahaan bukan akun berawalan @
    assert.equal(job.sourceGroupId, res.sourceGroupId)  // semua kandidat satu kelompok sumber
  }
  assert.equal(new Set(res.jobs.map((j) => j.publicationFingerprint)).size, EXPECTED.length)  // sidik jari publikasi unik per kandidat
})

// Perilaku: baris pembuka utas bukan perusahaan, posisi, atau bagian deskripsi.
test('multi-perusahaan: baris pembuka utas bukan perusahaan, posisi, atau bagian blok mana pun', () => {
  const res = parse(THREAD)  // parse utas
  assert.equal(res.jobs.some((j) => /CRYPTO|OPPORTUNIT/i.test(`${j.company} ${j.title}`)), false)  // tidak ada kandidat bernama judul utas
  for (const job of res.jobs) assert.doesNotMatch(job.description, /CRYPTO CARD PROJECTS/)  // deskripsi tidak memuat judul utas
})

// Perilaku: deskripsi tiap kandidat hanya berisi teks blok perusahaannya sendiri.
test('multi-perusahaan: deskripsi tiap kandidat hanya teks blok perusahaannya, tidak membawa perusahaan lain', () => {
  const res = parse(THREAD)  // parse utas
  for (const job of res.jobs) {
    const others = EXPECTED.map((e) => e[0]).filter((c) => c !== job.company)  // nama perusahaan lain
    for (const other of others) assert.doesNotMatch(job.description, new RegExp(other, 'i'), `${job.company} memuat ${other}`)  // tidak muncul di deskripsi
    assert.match(job.description, new RegExp(job.company, 'i'))  // nama sendiri muncul
  }
})

// Perilaku: tautan tanpa skema (kast.xyz/en/careers) dikenali sebagai tautan melamar.
test('multi-perusahaan: tautan tanpa skema (kast.xyz/en/careers) dikenali sebagai situs karier dan kanal web, bukan hilang', () => {
  const res = parse(THREAD)
  const kast = res.jobs.filter((j) => j.company === 'KASTxyz')  // kandidat KASTxyz
  assert.equal(kast.length, 4)  // empat posisi
  for (const job of kast) {
    assert.equal(job.applyUrl, 'https://kast.xyz/en/careers')  // tautan melamar diberi https
    assert.equal(job.channel.applyUrl, 'https://kast.xyz/en/careers')  // saluran melamar memakai tautan yang sama
    assert.notEqual(job.channel.channel, 'email_direct')  // bukan saluran email
  }
  assert.ok(res.acceptedUrls.includes('https://kast.xyz/en/careers'))  // tautan diterima
  assert.ok(res.acceptedUrls.includes('https://wirexapp.com/company/career'))  // tautan perusahaan lain juga diterima
})

// Perilaku: baris KASTxyz yang ditempel sendirian terbaca sama dengan di dalam utas.
test('multi-perusahaan: baris KASTxyz yang ditempel sendirian terbaca sama dengan di dalam utas', () => {
  const alone = parse(THREAD_LINES[1])  // tempel satu baris
  assert.deepEqual(rows(alone), EXPECTED.filter((e) => e[0] === 'KASTxyz'))  // hasil sama dengan harapan KASTxyz
  const inThread = parse(THREAD).jobs.filter((j) => j.company === 'KASTxyz')  // versi di dalam utas
  assert.deepEqual(alone.jobs.map((j) => [j.company, j.title, j.location, j.applyUrl]), inThread.map((j) => [j.company, j.title, j.location, j.applyUrl]))  // isi kandidat sama
})

// Perilaku: butir berbaris-baris ("kunci:" di baris berikutnya) terbaca sama dengan bentuk satu baris.
test('multi-perusahaan: butir berbaris-baris ("kunci:" di baris berikutnya) dan baris kosong antarbutir terbaca sama', () => {
  const multiline = [  // teks multi-baris
    THREAD_HEADER,
    '',
    '1. @wirexapp',  // perusahaan 1
    'roles: Product, Engineering, Compliance, Commercial, Operations',
    'location: Remote / Global',
    'apply: wirexapp.com/company/career',
    '',
    '2. @KASTxyz',  // perusahaan 2
    'roles: Product, Engineering, Legal, Sales',
    'location: Global / Remote / US / Europe',
    'apply: kast.xyz/en/careers',
    '',
    '3. @RedotPay',  // perusahaan 3
    'roles: Card Product Manager, Backend Engineer, Compliance Analyst',
    'location: Hong Kong / Remote',
    'apply: redotpay.com/careers',
    '',
    'Ikuti akun ini untuk utas berikutnya.',  // kalimat penutup yang bukan lowongan
  ].join('\n')
  assert.deepEqual(rows(parse(multiline)), EXPECTED.slice(0, 12))  // 12 kandidat pertama sama dengan harapan
})

// Perilaku: tempelan satu baris tanpa Enter dipecah per "N. @akun".
test('multi-perusahaan: tempelan satu baris tanpa Enter dipecah per "N. @akun" dan hasilnya sama', () => {
  assert.deepEqual(rows(parse(THREAD_LINES.slice(0, 3).join(' '))), EXPECTED.slice(0, 12))  // tiga butir dalam satu baris
  assert.deepEqual(rows(parse(`${THREAD_HEADER} ${THREAD_LINES.slice(0, 3).join(' ')}`)), EXPECTED.slice(0, 12))  // dengan kepala utas di depan
})

// Perilaku: "N. Perusahaan" tanpa akun juga satu kelompok, dengan banyak posisi.
test('multi-perusahaan: "N. Perusahaan" tanpa akun juga satu kelompok, dengan nama pada baris butir sebagai perusahaannya', () => {
  const res = parse(['1. Studio Kreasi - roles: Admin Operasional, Social Media Specialist - location: Sleman', '2. Kopi Ruang Kerja - roles: Barista - location: Bantul'].join('\n'))  // dua perusahaan tanpa akun
  assert.deepEqual(
    res.jobs.map((j) => [j.company, j.title, j.location]),  // ringkas hasil
    [
      ['Studio Kreasi', 'Admin Operasional', 'Sleman'],  // perusahaan pertama, posisi 1
      ['Studio Kreasi', 'Social Media Specialist', 'Sleman'],
      ['Kopi Ruang Kerja', 'Barista', 'Bantul'],  // perusahaan kedua
    ],
  )
})

// Perilaku: blok tanpa tautan atau email tidak meminjam milik blok tetangga.
test('multi-perusahaan: blok tanpa tautan atau email tidak meminjam milik blok lain, dan lokasi hilang ditandai belum terbaca', () => {
  const res = parse(  // tiga blok dengan kelengkapan berbeda
    [
      '1. @alpha - roles: Backend Engineer - location: Jakarta - apply: alpha.example.org/careers',  // alpha punya tautan
      '2. @beta - roles: Data Analyst',  // beta tanpa tautan dan lokasi
      '3. @gamma - roles: Designer - location: Remote - apply: hr@gamma-studio.co.id',  // gamma hanya email
    ].join('\n'),
  )
  const [a, b, g] = res.jobs  // ambil kandidat a, b, g
  assert.equal(a.applyUrl, 'https://alpha.example.org/careers')  // tautan alpha
  assert.equal(b.company, 'beta')  // nama beta
  assert.equal(b.applyUrl, null)  // beta tanpa tautan
  assert.equal(b.applyEmail, null)  // beta tanpa email
  assert.deepEqual(b.unreadFields, ['location'])  // lokasi beta belum terbaca
  assert.equal(g.applyUrl, null)  // gamma tanpa tautan
  assert.equal(g.applyEmail, 'hr@gamma-studio.co.id')  // gamma pakai email sendiri
  assert.equal(g.channel.channel, 'email_direct')  // saluran email langsung
  assert.equal(a.applyEmail, null)  // alpha tidak meminjam email
})

// Perilaku: tautan LinkedIn dalam satu blok memberi peringatan manual hanya untuk blok itu.
test('multi-perusahaan: tautan LinkedIn satu blok memberi peringatan manual hanya pada kandidat blok itu', () => {
  const res = parse(  // dua blok
    ['1. @alpha - roles: Backend Engineer - apply: https://www.linkedin.com/jobs/view/123456', '2. @beta - roles: Data Analyst - apply: beta.id/karir'].join('\n'),
  )
  assert.equal(res.jobs[0].warnings.length, 1)  // satu peringatan di blok pertama
  assert.match(res.jobs[0].warnings[0], /LinkedIn/)  // menyebut LinkedIn
  assert.deepEqual(res.jobs[1].warnings, [])  // blok kedua tanpa peringatan
  assert.equal(res.jobs[1].applyUrl, 'https://beta.id/karir')  // tautan blok kedua utuh
})

// Perilaku: lebih dari 50 kandidat dipotong jujur, peringatan menyebut jumlah, perusahaan terakhir, dan cara melanjutkan.
test('multi-perusahaan: lebih dari 50 kandidat dipotong jujur, peringatan memuat jumlah asli, dan tidak ada kandidat salah perusahaan', () => {
  const companies = 23  // 23 perusahaan
  const perCompany = 4  // empat posisi tiap perusahaan
  const text = [  // susun teks 92 kandidat
    '23 CRYPTO CARD PROJECTS. 100+ JOB OPPORTUNITIES.',
    ...Array.from({ length: companies }, (_, c) => {  // satu butir per perusahaan
      const roles = Array.from({ length: perCompany }, (_, r) => `Role${c + 1}x${r + 1} Engineer`).join(', ')
      return `${c + 1}. @company${c + 1} - roles: ${roles} - location: City${c + 1} - apply: company${c + 1}.com/careers`
    }),
  ].join('\n')
  const res = parse(text)  // parse
  const total = companies * perCompany  // total sebelum dipotong
  assert.equal(total > MAX_OFF_PORTAL_CANDIDATES, true)  // lebih besar dari batas
  assert.equal(res.jobs.length, MAX_OFF_PORTAL_CANDIDATES)  // hanya batas yang diambil
  // Setiap kandidat yang tampil milik perusahaan yang namanya tertulis di judulnya.
  for (const job of res.jobs) {  // tiap kandidat konsisten
    const m = /^Role(\d+)x(\d+) Engineer$/.exec(job.title)  // judul berpola RoleXxY
    assert.ok(m, job.title)
    const n = Number(m![1])  // nomor perusahaan
    assert.equal(job.company, `company${n}`, job.title)  // perusahaan cocok judul
    assert.equal(job.location, `City${n}`, job.title)  // lokasi cocok
    assert.equal(job.applyUrl, `https://company${n}.com/careers`, job.title)  // tautan cocok
  }
  // 50 kandidat = 12 perusahaan penuh + 2 posisi perusahaan ke-13.
  const warning = res.warnings.find((w) => /memuat/.test(w))  // peringatan pemotongan
  assert.ok(warning, res.warnings.join(' | '))  // peringatan ada
  assert.match(warning!, new RegExp(`${total} lowongan dari ${companies} perusahaan`))  // menyebut total dan jumlah perusahaan
  assert.match(warning!, new RegExp(`${MAX_OFF_PORTAL_CANDIDATES} pertama`))  // menyebut 50 pertama
  assert.match(warning!, /sampai perusahaan ke-13/)  // menyebut perusahaan terakhir terbaca
  assert.match(warning!, /tempel sisanya/i)  // menyuruh tempel sisanya
})

// Perilaku: tepat 50 kandidat tidak memberi peringatan pemotongan.
test('multi-perusahaan: tepat 50 kandidat tidak memberi peringatan pemotongan', () => {
  const text = Array.from({ length: 10 }, (_, c) => `${c + 1}. @firm${c + 1} - roles: A${c + 1}1 Engineer, A${c + 1}2 Engineer, A${c + 1}3 Engineer, A${c + 1}4 Engineer, A${c + 1}5 Engineer`).join('\n')  // sepuluh perusahaan lima posisi
  const res = parse(text)  // parse
  assert.equal(res.jobs.length, 50)  // 50 kandidat
  assert.equal(res.warnings.some((w) => /memuat/.test(w)), false)  // tanpa peringatan memuat
})

// Perilaku: daftar posisi bernomor biasa dan butir kualifikasi bernomor bukan tempelan multi-perusahaan.
test('daftar posisi bernomor biasa dan butir kualifikasi bernomor bukan tempelan multi-perusahaan', () => {
  assert.equal(splitCompanyBlocks('Posisi:\n1. Backend Engineer\n2. Data Analyst\nLokasi: Jakarta\nApply: https://acme.id/jobs'), null)  // daftar posisi tidak dipecah
  assert.equal(splitCompanyBlocks('PT Maju membuka lowongan:\n1. Admin\nLokasi: Solo\n2. Kasir\nLokasi: Solo'), null)  // butir kualifikasi tidak dipecah
  const res = parse('PT Maju Jaya membuka lowongan:\n1. Backend Engineer\n2. Data Analyst\nLokasi: Jakarta\nApply: https://acme.id/jobs')  // parse tetap satu perusahaan
  assert.deepEqual(res.jobs.map((j) => [j.company, j.title]), [['PT Maju Jaya', 'Backend Engineer'], ['PT Maju Jaya', 'Data Analyst']])
  // Satu butir akun saja bukan tempelan multi-perusahaan: jalur lama (satu perusahaan) tetap dipakai.
  assert.equal(splitCompanyBlocks(THREAD_LINES[0]), null)  // satu baris saja bukan multi-perusahaan
})

// Perilaku: cadangan AI tidak pernah dipanggil, termasuk bila ada butir yang tidak lengkap.
test('multi-perusahaan: cadangan AI tidak pernah dipanggil, termasuk bila ada blok yang belum terbaca', async () => {
  let calls = 0  // penghitung panggilan AI
  const extract = async () => {  // AI palsu
    calls++  // hitung
    return { is_job_posting: true, jobs: [{ title: 'Product', company: 'wirexapp', location: null, apply_url: null, apply_email: null }] }
  }
  const complete = await parseOffPortalPostingWithAi({ rawText: THREAD, sourceType: 'off_portal_caption' }, NOW, { extract, userId: 'u1' })  // utas lengkap
  assert.deepEqual(rows(complete), EXPECTED)  // hasil aturan saja
  const withGap = await parseOffPortalPostingWithAi(  // utas dengan butir kurang lengkap
    { rawText: ['Lowongan terbaru!', '1. @alpha - roles: Backend Engineer - location: Jakarta', '2. @beta'].join('\n'), sourceType: 'off_portal_caption' },
    NOW,
    { extract, userId: 'u1' },  // AI disuntikkan tapi tidak dipakai
  )
  assert.deepEqual(withGap.jobs.map((j) => [j.company, j.title, j.unreadFields.join('+')]), [  // butir tak lengkap ditandai belum terbaca
    ['alpha', 'Backend Engineer', ''],  // alpha lengkap
    ['beta', 'Lowongan Off-Portal', 'title+location'],  // beta: judul dan lokasi belum terbaca
  ])
  assert.equal(calls, 0)  // AI tidak dipanggil sama sekali
})

// Perilaku: batas simpan sama dengan batas pratinjau, jadi 14 kandidat tidak ada yang hilang saat disimpan.
test('simpan: batas simpan sama dengan batas pratinjau, jadi 12 kandidat tidak dipotong diam-diam menjadi 10', async () => {
  const inserted: any[] = []  // baris yang disisipkan
  const db: any = {  // database palsu
    from() {  // tiruan from()
      return {
        select() {  // tiruan select
          const q: any = { eq: () => q, limit: () => Promise.resolve({ data: [], error: null }) }  // tidak ada duplikat lama
          return q
        },
        insert(payload: any) {  // tiruan insert
          inserted.push(payload)  // catat baris
          return { select: () => Promise.resolve({ data: [{ id: `priv-${inserted.length}`, ...payload }], error: null }) }
        },
      }
    },
  }
  const parsed = parse(THREAD)  // parse utas
  assert.equal(parsed.jobs.length, 14)  // 14 kandidat
  const res = await savePrivateOffPortalJobs(db, 'user-1', parsed.jobs, NOW)  // simpan
  assert.equal(res.saved, true)  // tersimpan
  assert.equal(inserted.length, 14)  // 14 baris disisipkan
  assert.deepEqual(inserted.map((r) => r.company), parsed.jobs.map((j) => j.company))  // perusahaan sama urutannya
})
