// Tes unit untuk services/off-portal-extract.ts dan off-portal-ingest.service.ts: tautan yang terpotong elipsis (…, ..., %E2%80%A6) pada salinan postingan X tidak boleh disimpan sebagai tautan melamar yang rusak.
// Jenis: unit murni dengan teks sintetis, tanpa jaringan dan tanpa database; satu test memakai pengekstrak AI palsu. Jalankan: npx tsx --test tests/off-portal-truncated-url.test.ts
// Aturan: tautan terpotong dipotong ke "/" terakhir yang utuh (situs karier), diberi peringatan, dan tidak pernah memuat elipsis; nama host yang mungkin terpotong dibuang; tautan WhatsApp, formulir, dan link pendek yang terpotong dibuang.
// Padanan Laravel: unit test sanitizer/URL normalizer dengan data provider, plus feature test parser yang memeriksa peringatan di respons.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
// Fungsi pembersih teks dan pemindai tautan dari off-portal-extract:
import {
  isTruncatedUrlText,  // cek apakah teks tautan terpotong
  maskTruncatedUrls,  // menyamarkan tautan terpotong di teks
  normalizeCopiedPostText,  // merapikan salinan teks X
  repairTruncatedUrl,  // memulihkan tautan terpotong ke bagian utuhnya
  scanTextUrls,  // memindai semua tautan di teks
  splitCaptionLines,  // memecah caption menjadi baris
  scanApplyKeyUrls,  // memindai tautan di nilai "apply:"
} from '../services/off-portal-extract.js'
// Peringatan dan parser dari off-portal-ingest.service:
import {
  LINKEDIN_MANUAL_APPLY_WARNING,  // peringatan: tautan LinkedIn harus dilamar manual
  TRUNCATED_URL_WARNING,  // peringatan: tautan terpotong
  parseOffPortalPosting,  // parser aturan
  parseOffPortalPostingWithAi,  // parser dengan cadangan AI
  truncatedUrlSummary,  // ringkasan peringatan tingkat hasil
  type OffPortalParseInput,  // tipe masukan parser
  type OffPortalParseResult,  // tipe hasil parser
} from '../services/off-portal-ingest.service.js'
import type { OffPortalAiExtractor } from '../services/off-portal-ai.service.js'  // tipe pengekstrak AI (dipalsukan di test)

const NOW = new Date('2026-11-27T12:00:00Z')  // waktu tetap

/**
 * Temuan production 27 Nov 2026 04.55 WIB: teks yang disalin dari web X menampilkan tautan panjang dalam bentuk terpotong,
 * "wirexapp.com/company/career…" dan "linkedin.com/company/redotpay/jo…". Parser dulu menyimpannya apa adanya, jadi tautan lamaran
 * menjadi "https://wirexapp.com/company/career%E2%80%A6". Tautan seperti itu rusak dan tidak boleh disimpan utuh.
 */
const parse = (rawText: string, extra: Partial<OffPortalParseInput> = {}): OffPortalParseResult =>
  parseOffPortalPosting({ rawText, sourceType: 'off_portal_caption', ...extra }, NOW)  // pembantu: jalankan parser aturan pada teks caption

/** Semua bidang URL pada hasil, untuk memastikan tidak ada elipsis di mana pun. */
function urlFields(res: OffPortalParseResult): string[] {
  const out: Array<string | null> = [...res.acceptedUrls, ...res.rejectedUrls, ...res.socialPosts.map((p) => p.url)]  // kumpulkan semua kolom tautan dari hasil
  for (const j of res.jobs) out.push(j.applyUrl, j.whatsappUrl, j.channel.applyUrl, j.channel.resolvedApplyUrl)  // tautan melamar, WhatsApp, dan saluran tiap kandidat
  return out.filter((u): u is string => typeof u === 'string')  // hanya yang berupa teks
}

// Pembantu: pastikan tidak ada tautan di hasil yang memuat elipsis.
function assertNoEllipsisInUrls(res: OffPortalParseResult): void {
  for (const u of urlFields(res)) {  // tiap tautan
    assert.doesNotMatch(u, /…|%E2%80%A6|\.{3}/i, `URL memuat elipsis: ${u}`)  // tidak memuat elipsis dalam tiga bentuk
  }
}

const HEADER = '23 CRYPTO CARD PROJECTS. 100+ JOB OPPORTUNITIES.'  // judul utas yang tidak dipakai sebagai perusahaan

// Bentuk salinan asli: nilai "apply:" di baris sendiri, tanpa skema, terpotong elipsis.
const X_COPY = [
  // Fixture: salinan X asli dengan tiga tautan terpotong atau utuh.
  HEADER,
  '',
  '1. ',  // butir 1
  '@wirexapp',  // akun wirexapp
  '',
  '- roles: Product, Engineering',
  '- location: Remote / Global',
  '- apply: ',
  'wirexapp.com/company/career…',  // tautan terpotong elipsis
  '',
  '',
  '2. ',  // butir 2
  '@KASTxyz',  // akun KASTxyz
  '',
  '- roles: Product, Legal',
  '- location: Global / Remote',
  '- apply: ',
  'https://t.co/qBt13FOKRu',  // tautan pendek utuh
  '',
  '',
  '3. ',  // butir 3
  '@RedotPay',  // akun RedotPay
  '',
  '- roles: Card Product Manager',
  '- location: Hong Kong / Remote',
  '- apply: ',
  'linkedin.com/company/redotpay/jo…',  // tautan LinkedIn terpotong
  '',
].join('\n')

// Perilaku: tautan terpotong dipotong ke "/" terakhir yang utuh, tidak pernah memuat elipsis, dan hasilnya diberi peringatan ringkasan.
test('salinan X: tautan terpotong dipotong ke "/" terakhir, tidak pernah memuat elipsis, dan kandidatnya diberi peringatan', () => {
  const res = parse(X_COPY)  // parse salinan X
  assert.deepEqual(  // hasil per kandidat
    res.jobs.map((j) => [j.company, j.title, j.applyUrl]),
    [
      ['wirexapp', 'Product', 'https://wirexapp.com/company/'],  // wirexapp: situs karier utuh
      ['wirexapp', 'Engineering', 'https://wirexapp.com/company/'],
      ['KASTxyz', 'Product', 'https://t.co/qBt13FOKRu'],  // KASTxyz: tautan utuh tidak berubah
      ['KASTxyz', 'Legal', 'https://t.co/qBt13FOKRu'],
      ['RedotPay', 'Card Product Manager', 'https://linkedin.com/company/redotpay/'],  // RedotPay: dipotong ke direktori utuh
    ],
  )
  assertNoEllipsisInUrls(res)  // tidak ada elipsis di mana pun
  assert.deepEqual(res.acceptedUrls, ['https://t.co/qBt13FOKRu', 'https://wirexapp.com/company/', 'https://linkedin.com/company/redotpay/'])  // tautan diterima tanpa elipsis
  assert.deepEqual(res.rejectedUrls, [])  // tidak ada yang ditolak

  for (const job of res.jobs.filter((j) => j.company === 'wirexapp')) assert.deepEqual(job.warnings, [TRUNCATED_URL_WARNING])
  // Blok yang tautannya utuh tidak ikut diberi peringatan.
  for (const job of res.jobs.filter((j) => j.company === 'KASTxyz')) assert.deepEqual(job.warnings, [])
  assert.ok(res.warnings.includes(truncatedUrlSummary(3, 5)), res.warnings.join('\n'))  // ringkasan: 3 dari 5 lowongan terkena
  assert.match(truncatedUrlSummary(3, 5), /3 dari 5 lowongan/)  // teks ringkasan menyebut jumlahnya
})

// Perilaku: LinkedIn terpotong tetap dilamar manual, tidak didukung agen, dan diberi dua peringatan.
test('LinkedIn terpotong: tetap lamar manual dan tidak didukung agen, ditambah peringatan terpotong', () => {
  const redot = parse(X_COPY).jobs.find((j) => j.company === 'RedotPay')  // cari kandidat RedotPay
  assert.ok(redot)  // ada
  assert.equal(redot.applyUrl, 'https://linkedin.com/company/redotpay/')  // tautan dipotong ke direktori perusahaan
  assert.deepEqual(redot.warnings, [LINKEDIN_MANUAL_APPLY_WARNING, TRUNCATED_URL_WARNING])  // dua peringatan: LinkedIn manual dan tautan terpotong
  assert.equal(redot.channel.manualOnly, true)  // hanya manual
  assert.equal(redot.channel.autoWorkerSupported, false)  // worker otomatis tidak mendukung
  assert.equal(redot.channel.extensionSupported, false)  // ekstensi tidak mendukung
})

// Perilaku: tiga bentuk elipsis (…, tiga titik, %E2%80%A6) pada tautan bersekema menghasilkan hasil yang sama.
test('tiga bentuk elipsis (U+2026, tiga titik, %E2%80%A6) pada tautan bersekema memberi hasil yang sama', () => {
  const forms = ['…', '...', '%E2%80%A6', '....']  // empat bentuk akhiran
  for (const tail of forms) {  // tiap bentuk
    const res = parse(`Acme is hiring a Backend Engineer.\nLocation: Jakarta\nApply: https://acme.co.id/karir/lowongan/backend-eng${tail}`)
    assert.equal(res.jobs.length, 1, tail)  // satu kandidat
    assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/lowongan/', tail)  // tautan dipotong ke direktori utuh
    assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING], tail)  // peringatan terpotong
    assert.deepEqual(res.acceptedUrls, ['https://acme.co.id/karir/lowongan/'], tail)  // tautan diterima tanpa elipsis
    assert.ok(res.warnings.includes(truncatedUrlSummary(1, 1)), tail)  // ringkasan 1 dari 1
    assertNoEllipsisInUrls(res)  // tanpa elipsis
  }
})

// Perilaku: tiga bentuk elipsis pada tautan tanpa skema di nilai "apply:" juga dipulihkan.
test('tiga bentuk elipsis pada tautan tanpa skema di nilai "apply:" memberi hasil yang sama', () => {
  for (const tail of ['…', '...', '%E2%80%A6']) {  // tiap bentuk
    const res = parse(`Acme is hiring a Backend Engineer.\nLocation: Jakarta\nApply: acme.co.id/karir/lowongan/backend-eng${tail}`)
    assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/lowongan/', tail)  // tautan dipulihkan
    assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING], tail)  // peringatan terpotong
    assertNoEllipsisInUrls(res)  // tanpa elipsis
  }
})

// Perilaku: tiga titik di ujung tautan tidak lagi dipangkas diam-diam menjadi tautan lain; dipotong ke direktori dan diberi peringatan.
test('tiga titik di ujung tautan tidak lagi dipangkas diam-diam menjadi tautan yang tampak utuh', () => {
  const res = parse('Daftar sekarang di https://acme.co.id/karir/lowongan-backend...')  // teks dengan tautan berujung titik-titik
  assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/')  // dipotong ke direktori utuh
  assert.notEqual(res.jobs[0].applyUrl, 'https://acme.co.id/karir/lowongan-backend')  // bukan tautan yang dipangkas diam-diam
  assert.ok(res.jobs[0].warnings.includes(TRUNCATED_URL_WARNING))  // peringatan terpotong
})

// Perilaku: elipsis di query atau fragmen: jalur sudah utuh, hanya sisanya dibuang.
test('elipsis di query atau fragmen: jalur sudah utuh, hanya sisanya dibuang', () => {
  assert.equal(repairTruncatedUrl('https://acme.co.id/karir/backend?ref=ab…'), 'https://acme.co.id/karir/backend')  // query terpotong
  assert.equal(repairTruncatedUrl('https://acme.co.id/karir/backend#bag…'), 'https://acme.co.id/karir/backend')  // fragmen terpotong
  assert.equal(repairTruncatedUrl('acme.co.id?ref=ab...'), 'https://acme.co.id/')  // tanpa skema, tiga titik di query
})

// Perilaku: bila hanya domain yang tersisa, origin dipakai sebagai situs karier dengan peringatan.
test('hanya domain yang tersisa: origin dipakai sebagai situs karier, dengan peringatan terpotong', () => {
  const res = parse('Acme is hiring a Backend Engineer.\nApply: wirexapp.com/care…')  // apply hanya domain terpotong
  assert.equal(res.jobs[0].applyUrl, 'https://wirexapp.com/')  // origin sebagai tautan
  assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING])  // peringatan terpotong
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: nama host sendiri mungkin terpotong: tidak ada tautan yang disimpan, hanya peringatan.
test('nama host sendiri mungkin terpotong: tidak ada tautan yang disimpan, hanya peringatan', () => {
  for (const value of ['wirexapp.co…', 'https://wirexapp.co…', 'wirexapp.com...']) {  // host terpotong berbagai bentuk
    const res = parse(`Acme is hiring a Backend Engineer.\nApply: ${value}`)  // parse
    assert.equal(res.jobs[0].applyUrl, null, value)  // tidak ada tautan melamar
    assert.deepEqual(res.acceptedUrls, [], value)  // tidak ada tautan diterima
    assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING], value)  // peringatan terpotong
    assert.ok(res.warnings.includes(truncatedUrlSummary(1, 1)), value)  // ringkasan 1 dari 1
  }
})

// Perilaku: tautan pendek, WhatsApp, dan formulir yang terpotong dibuang, bukan dipangkas.
test('tautan pendek, WhatsApp, dan formulir yang terpotong dibuang, bukan dipangkas ke origin yang menyesatkan', () => {
  for (const value of ['https://wa.me/62812345…', 'https://forms.gle/AbCdEfGh…', 'https://bit.ly/3xYz…', 'https://t.co/72KMn8…', 'https://docs.google.com/forms/d/e/1FAIpQLSf…', 'https://tally.so/r/wMd…']) {  // bentuk terpotong dari WhatsApp, formulir, dan link pendek
    assert.equal(repairTruncatedUrl(value), null, value)  // repair mengembalikan null
    const res = parse(`Acme is hiring a Backend Engineer.\nApply: ${value}`)  // parse
    assert.equal(res.jobs[0].applyUrl, null, value)  // tanpa tautan melamar
    assert.equal(res.jobs[0].whatsappUrl, null, value)  // tanpa tautan WhatsApp
    assert.equal(res.jobs[0].formProvider, null, value)  // tanpa penyedia formulir
    assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING], value)  // peringatan terpotong
  }
})

// Perilaku: tautan ATS yang terpotong dipangkas ke papan perusahaannya.
test('tautan ATS yang terpotong dipangkas ke papan perusahaannya', () => {
  assert.equal(repairTruncatedUrl('https://boards.greenhouse.io/acme/jobs/12345…'), 'https://boards.greenhouse.io/acme/jobs/')  // Greenhouse ke papan perusahaan
  assert.equal(repairTruncatedUrl('https://jobs.lever.co/acme/8a7b…'), 'https://jobs.lever.co/acme/')  // Lever ke papan perusahaan
})

// Perilaku: tautan utuh didahulukan atas bagian utuh dari tautan terpotong, dan peringatan tetap ada.
test('tautan utuh didahulukan atas bagian utuh dari tautan terpotong, dan peringatan tetap ada', () => {
  const res = parse('Acme is hiring a Backend Engineer.\nApply: acme.co.id/karir/backend…\nAtau lamar lewat https://boards.greenhouse.io/acme/jobs/12345')  // satu tautan utuh dan satu terpotong
  assert.equal(res.jobs[0].applyUrl, 'https://boards.greenhouse.io/acme/jobs/12345')  // tautan utuh dipilih
  assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING])  // peringatan tetap muncul
  assert.deepEqual(res.acceptedUrls, ['https://boards.greenhouse.io/acme/jobs/12345', 'https://acme.co.id/karir/'])  // hanya yang utuh diterima
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: tautan yang sama utuh di satu tempat dan terpotong di tempat lain tetap dihitung terpotong.
test('tautan yang sama utuh di satu tempat dan terpotong di tempat lain tetap dianggap tautan utuh', () => {
  const scan = scanTextUrls('Lamar: https://acme.co.id/karir/ dan https://acme.co.id/karir/backend…')  // pindai teks
  assert.deepEqual(scan.urls, [{ url: 'https://acme.co.id/karir/', truncated: false }])  // satu tautan, ditandai terpotong
  assert.equal(scan.truncatedCount, 1)  // hitungan terpotong satu
})

// Perilaku: URL normal tidak berubah: tanpa peringatan terpotong, titik akhir kalimat dibuang, email tidak disentuh.
test('URL normal tidak berubah: tanpa peringatan terpotong, titik akhir kalimat tetap dibuang seperti dulu', () => {
  const res = parse('Acme is hiring a Backend Engineer.\nLocation: Jakarta\nApply: https://acme.co.id/karir/lowongan/backend-engineer.')  // URL dengan titik akhir kalimat
  assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/lowongan/backend-engineer')  // titik akhir dibuang
  assert.deepEqual(res.jobs[0].warnings, [])  // tanpa peringatan
  assert.deepEqual(res.warnings, [])  // tanpa peringatan tingkat hasil
  assert.deepEqual(res.acceptedUrls, ['https://acme.co.id/karir/lowongan/backend-engineer'])  // tautan diterima

  const bare = parse('Acme is hiring a Backend Engineer.\nApply: www.acme.co.id/karir')  // tautan tanpa skema
  assert.equal(bare.jobs[0].applyUrl, 'https://www.acme.co.id/karir')  // diberi https
  assert.deepEqual(bare.jobs[0].warnings, [])  // tanpa peringatan

  const email = parse('Acme is hiring a Backend Engineer. Kirim CV ke hr@acme.co.id... segera!')  // email melamar
  assert.equal(email.jobs[0].applyEmail, 'hr@acme.co.id')  // email terbaca
  assert.deepEqual(email.jobs[0].warnings, [])  // tanpa peringatan
  assert.deepEqual(email.warnings, [])  // tanpa peringatan tingkat hasil
})

// Perilaku: elipsis di teks biasa (bukan tautan) tidak memicu peringatan tautan terpotong.
test('elipsis di teks biasa (bukan tautan) tidak memicu peringatan tautan terpotong', () => {
  const res = parse('Acme is hiring a Backend Engineer… cek detailnya ya...\nApply: https://acme.co.id/karir/backend-engineer')  // elipsis di kalimat
  assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/backend-engineer')  // tautan tetap utuh
  assert.deepEqual(res.jobs[0].warnings, [])  // tanpa peringatan
  assert.deepEqual(res.warnings, [])  // tanpa peringatan tingkat hasil
})

// Perilaku: tautan terpotong di kolom sumber dan hasil baca QR tidak disimpan dengan elipsis.
test('tautan terpotong di kolom sumber dan hasil baca QR tidak disimpan dengan elipsis', () => {
  const res = parse('Acme is hiring a Backend Engineer.', {  // tautan sumber dan QR
    sourceUrl: 'https://acme.co.id/karir/lowongan/backend-eng…',  // sumber terpotong
    qrUrls: ['https://acme.co.id/qr/abc%E2%80%A6'],  // QR terpotong
  })
  assert.deepEqual(res.acceptedUrls, ['https://acme.co.id/karir/lowongan/', 'https://acme.co.id/qr/'])  // hanya bagian utuh yang diterima
  assert.equal(res.jobs[0].applyUrl, 'https://acme.co.id/karir/lowongan/')  // tautan melamar dari bagian utuh
  assert.deepEqual(res.jobs[0].warnings, [TRUNCATED_URL_WARNING])  // peringatan terpotong
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: tautan postingan sosial yang terpotong tetap hanya sumber, tidak menjadi tautan melamar.
test('tautan postingan sosial yang terpotong tetap hanya sumber, dan tidak menjadi tautan lamaran', () => {
  const res = parse('Acme is hiring a Backend Engineer.\nSumber: https://x.com/acme/status/178493…')  // sumber sosial terpotong
  assert.deepEqual(res.jobs[0].applyUrl, null)  // tidak ada tautan melamar
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: tautan ATS terpotong di deskripsi tidak menjadi tautan lamaran hasil klasifikasi.
test('tautan ATS terpotong di deskripsi tidak menjadi tautan lamaran hasil klasifikasi kanal', () => {
  const res = parse('Acme is hiring a Backend Engineer.\nApply: https://acme.co.id/karir\nBerkas lain: https://jobs.lever.co/acme/8a7b…')  // apply ATS terpotong
  const job = res.jobs[0]  // kandidat pertama
  assert.equal(job.applyUrl, 'https://acme.co.id/karir')  // tautan memakai situs karier utuh
  assert.doesNotMatch(String(job.channel.resolvedApplyUrl ?? ''), /lever|…|%E2%80%A6/)  // saluran tidak memakai tautan terpotong
  assertNoEllipsisInUrls(res)  // tanpa elipsis
  // Deskripsi tersimpan apa adanya untuk pengguna; yang disaring hanya masukan klasifikasi kanal.
  assert.match(job.description, /8a7b…/)
  assert.equal(maskTruncatedUrls('a https://jobs.lever.co/acme/8a7b… b https://ok.example/x c'), 'a   b https://ok.example/x c')  // masker tautan terpotong di teks
})

// Perilaku: isTruncatedUrlText dan repairTruncatedUrl: tabel kasus.
test('isTruncatedUrlText dan repairTruncatedUrl: tabel kasus', () => {
  const truncated = ['wirexapp.com/company/career…', 'https://x.co/a…', 'https://x.co/a...', 'https://x.co/a%E2%80%A6', 'https://x.co/a%e2%80%a6', 'https://x.co/a…,', 'https://x.co/a....']  // teks yang terpotong
  for (const t of truncated) assert.equal(isTruncatedUrlText(t), true, t)  // semuanya terdeteksi
  const whole = ['https://x.co/a', 'https://x.co/a.', 'https://x.co/a..', 'https://x.co/a,', 'wirexapp.com/company/career', 'hr@acme.co.id']  // teks utuh
  for (const t of whole) assert.equal(isTruncatedUrlText(t), false, t)  // semuanya tidak terdeteksi

  const cases: Array<[string, string | null]> = [  // tabel [masukan, hasil pemulihan]
    ['wirexapp.com/company/career…', 'https://wirexapp.com/company/'],  // domain + direktori terpotong
    ['https://wirexapp.com/company/career…', 'https://wirexapp.com/company/'],
    ['http://wirexapp.com/company/career…', 'http://wirexapp.com/company/'],
    ['linkedin.com/company/redotpay/jo…', 'https://linkedin.com/company/redotpay/'],  // LinkedIn terpotong
    ['https://www.linkedin.com/company/redotpay/jobs/?ref=a…', 'https://www.linkedin.com/company/redotpay/jobs/'],
    ['wirexapp.com/…', 'https://wirexapp.com/'],  // hanya origin
    ['wirexapp.com…', null],  // host terpotong: null
    ['wirexapp.co…', null],
    ['https://wirexapp.com…', null],
    ['…', null],
    ['%E2%80%A6', null],  // hanya elipsis: null
    ['https://wa.me/62812345…', null],  // WhatsApp terpotong: null
    ['javascript:alert(1)//…', null],  // skema berbahaya: null
    ['ftp://acme.co.id/a/b…', null],  // skema ftp: null
  ]
  for (const [raw, expected] of cases) assert.equal(repairTruncatedUrl(raw), expected, raw)  // tiap kasus
})

// Perilaku: tempelan multi-perusahaan satu baris: tautan terpotong tiap blok dibaca per blok.
test('tempelan multi-perusahaan satu baris: tautan terpotong tiap blok dibaca sendiri', () => {
  const text = `${HEADER}  1. @wirexapp - roles: Product - location: Remote - apply: wirexapp.com/company/career…  2. @KASTxyz - roles: Legal - location: Global - apply: https://t.co/qBt13FOKRu`  // satu baris berisi dua blok
  const res = parse(text)  // parse
  assert.deepEqual(  // hasil per kandidat
    res.jobs.map((j) => [j.company, j.applyUrl, j.warnings]),
    [
      ['wirexapp', 'https://wirexapp.com/company/', [TRUNCATED_URL_WARNING]],  // blok pertama terpotong
      ['KASTxyz', 'https://t.co/qBt13FOKRu', []],  // blok kedua utuh
    ],
  )
  assert.ok(res.warnings.includes(truncatedUrlSummary(1, 2)))  // ringkasan 1 dari 2
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: salinan X yang terpotong dan yang rapi menghasilkan kandidat yang sama.
test('salinan X yang terpotong dan yang rapi menghasilkan kandidat yang sama', () => {
  const tidy = normalizeCopiedPostText(X_COPY)  // rapikan salinan
  assert.ok(tidy.includes('- apply: wirexapp.com/company/career…'))  // baris apply menyambung ke tautan
  assert.deepEqual(  // hasil rapi sama dengan hasil salinan asli
    parse(tidy).jobs.map((j) => [j.company, j.title, j.applyUrl, j.warnings]),
    parse(X_COPY).jobs.map((j) => [j.company, j.title, j.applyUrl, j.warnings]),
  )
})

// Perilaku: scanApplyKeyUrls mencatat nilai "apply:" terpotong, dan yang utuh tidak.
test('scanApplyKeyUrls: nilai "apply:" terpotong dicatat, dan yang utuh tidak berubah', () => {
  const lines = splitCaptionLines('apply: https://acme.co.id/a/b…\napply: acme.co.id/jobs\nlink: acme.co.id/x/y...')  // pecah caption jadi baris
  const scan = scanApplyKeyUrls(lines)  // pindai
  assert.deepEqual(scan.urls, [  // hasil pindai
    { url: 'https://acme.co.id/a/', truncated: true },  // terpotong
    { url: 'https://acme.co.id/jobs', truncated: false },  // utuh
    { url: 'https://acme.co.id/x/', truncated: true },  // terpotong
  ])
  assert.equal(scan.truncatedCount, 2)  // dua yang terpotong
})

// Perilaku: ringkasan tingkat hasil: tanpa jumlah bila semua lowongan terkena, dengan jumlah bila sebagian.
test('ringkasan tingkat hasil: tanpa jumlah bila semua lowongan terkena, dengan jumlah bila sebagian', () => {
  assert.doesNotMatch(truncatedUrlSummary(4, 4), /dari/)  // semua terkena: tanpa "dari"
  assert.match(truncatedUrlSummary(1, 4), /1 dari 4 lowongan/)  // sebagian: ada jumlah
  assert.doesNotMatch(truncatedUrlSummary(0, 0), /dari/)  // nol: tanpa "dari"
})

// Perilaku: hanya tautan sosial terpotong tanpa teks: pengguna diminta menempel caption.
test('hanya tautan sosial terpotong tanpa teks: pengguna diminta menempel caption, dan peringatan terpotong ikut tampil', () => {
  const res = parse('', { sourceUrl: 'https://www.instagram.com/p/Cxyz12…' })  // teks kosong dan sumber sosial terpotong
  assert.equal(res.needsCaption, true)  // perlu caption
  assert.ok(res.warnings.includes(truncatedUrlSummary(0, 0)))  // ringkasan menyebut terpotong
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// ---------------------------------------------------------------------------
// Cadangan AI
// ---------------------------------------------------------------------------

// Perilaku: cadangan AI yang mengembalikan tautan terpotong dari teks tidak membuat tautan rusak.
test('cadangan AI yang mengembalikan tautan terpotong dari teks tidak membuat tautan ber-elipsis tersimpan', async () => {
  const text = 'Kami butuh tenaga untuk bagian dapur di Kedai Senja. Daftar: https://kedai-senja.example/lowongan/dapur-ke… segera ya.'  // teks tanpa pola aturan
  const extract: OffPortalAiExtractor = async () => ({  // AI palsu
    is_job_posting: true,  // dianggap lowongan
    jobs: [{ title: 'bagian dapur', company: null, location: null, apply_url: 'https://kedai-senja.example/lowongan/dapur-ke…', apply_email: null }],  // AI mengembalikan tautan terpotong
  })
  const res = await parseOffPortalPostingWithAi({ rawText: text, sourceType: 'off_portal_caption' }, NOW, { extract, userId: 'u1', log: () => {} })  // parse dengan cadangan AI
  assert.equal(res.jobs[0].extraction, 'ai')  // diekstrak AI
  assert.equal(res.jobs[0].title, 'bagian dapur')  // judul dari AI
  assert.equal(res.jobs[0].applyUrl, 'https://kedai-senja.example/lowongan/')  // tautan dipulihkan ke direktori
  assert.ok(res.jobs[0].warnings.includes(TRUNCATED_URL_WARNING))  // peringatan terpotong
  assert.ok(res.warnings.includes(truncatedUrlSummary(1, 1)))  // ringkasan 1 dari 1
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})

// Perilaku: cadangan AI: tautan terpotong yang tidak bisa dipulihkan jatuh ke tautan lain yang utuh.
test('cadangan AI: tautan terpotong yang tidak bisa dipulihkan jatuh ke tautan aturan, tanpa elipsis', async () => {
  const text = 'Kami butuh tenaga untuk bagian dapur di Kedai Senja. Info: https://example.org/tentang. Daftar: https://forms.gle/DaftarKed…'  // teks dengan tautan lain
  const extract: OffPortalAiExtractor = async () => ({  // AI palsu
    is_job_posting: true,  // dianggap lowongan
    jobs: [{ title: 'bagian dapur', company: null, location: null, apply_url: 'https://forms.gle/DaftarKed…', apply_email: null }],
  })
  const res = await parseOffPortalPostingWithAi({ rawText: text, sourceType: 'off_portal_caption' }, NOW, { extract, userId: 'u1', log: () => {} })  // parse
  assert.equal(res.jobs[0].extraction, 'ai')  // diekstrak AI
  assert.equal(res.jobs[0].applyUrl, 'https://example.org/tentang')  // jatuh ke tautan utuh
  assert.ok(res.jobs[0].warnings.includes(TRUNCATED_URL_WARNING))  // peringatan terpotong
  assertNoEllipsisInUrls(res)  // tanpa elipsis
})
