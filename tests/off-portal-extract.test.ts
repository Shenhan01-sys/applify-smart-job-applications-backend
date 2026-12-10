// Tes unit untuk services/off-portal-extract.ts dan off-portal-ingest.service.ts: pembaca aturan (tanpa AI) yang mengubah caption atau tautan lowongan off-portal menjadi kandidat.
// Jenis: unit murni dengan teks sintetis; satu test memakai Fastify app.inject dan satu memakai database simpan palsu; tidak ada jaringan. Jalankan: npx tsx --test tests/off-portal-extract.test.ts
// Catatan: file test lain membaca file ini sebagai teks untuk memastikan 11 caption X di sini sama dengan yang dipakai di sana, jadi isi caption jangan diubah.
// Padanan Laravel: unit test parser teks dengan data provider; fixture caption nyata; feature test endpoint dengan $this->postJson.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { jobRoutes } from '../api/routes/jobs.js'  // rute lowongan yang diuji
import { detectSocialPostPlatform, isSocialPostUrl } from '../services/apply-channel.js'  // deteksi platform dan tautan postingan sosial
// Dari ingest off-portal:
import {
  LINKEDIN_MANUAL_APPLY_WARNING,  // peringatan: tautan LinkedIn dilamar manual
  parseOffPortalPosting,  // parser aturan murni
  type OffPortalParseInput,  // tipe masukan parser
} from '../services/off-portal-ingest.service.js'
import { companyFromUrl, cleanLocationValue, extractRoleTitles, splitRoleList } from '../services/off-portal-extract.js'  // pemungut nama perusahaan, bersih lokasi, pemungut judul, pemecah daftar posisi
import { savePrivateOffPortalJobs } from '../services/off-portal-save.service.js'  // penyimpan lowongan pribadi

const NOW = new Date('2026-11-26T12:00:00Z')  // waktu tetap uji

// Pembantu: jalankan parser aturan dengan tipe sumber caption.
function parse(input: OffPortalParseInput) {
  return parseOffPortalPosting({ sourceType: 'off_portal_caption', ...input }, NOW)  // gabungkan dengan masukan
}

/**
 * Caption X dari uji E2E production 26 Nov 2026 (thread @Nikitont, laporan Gemini di Brave). Bentuknya
 * "N. @Handle - roles: ... - location: ... - apply: <url>". Akun, lokasi, dan tautan diambil dari laporan;
 * isi `roles` hanya contoh karena laporan tidak mencatat teks posisinya.
 */
const X_CAPTIONS: Array<{
  caption: string  // teks caption
  company: string  // perusahaan yang diharapkan
  titles: string[]  // posisi yang diharapkan
  location: string  // lokasi yang diharapkan
  applyUrl: string | null  // tautan melamar yang diharapkan (null bila tidak ada)
  channel: 'public_ats' | 'external_web' | 'auth_portal'  // jenis saluran yang diharapkan
}> = [  // daftar fixture
  {
    caption: '2. @KASTxyz - roles: Software Engineer, Product Designer - location: Global / Remote / US / Europe - apply: https://www.kast.xyz/en/careers',  // caption KASTxyz
    company: 'KASTxyz',  // perusahaan
    titles: ['Software Engineer', 'Product Designer'],  // dua posisi
    location: 'Global / Remote / US / Europe',  // lokasi
    applyUrl: 'https://www.kast.xyz/en/careers',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '4. @EthenaPay - roles: Smart Contract Engineer - location: Remote - apply: https://apply.ethena.fi/jobs',  // caption EthenaPay
    company: 'EthenaPay',  // perusahaan
    titles: ['Smart Contract Engineer'],  // satu posisi
    location: 'Remote',  // lokasi
    applyUrl: 'https://apply.ethena.fi/jobs',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '6. @ether_fi - roles: Backend Engineer, Growth Lead - location: Global - apply: https://www.ether.fi/careers',  // caption ether_fi
    company: 'ether_fi',  // perusahaan
    titles: ['Backend Engineer', 'Growth Lead'],  // dua posisi
    location: 'Global',  // lokasi
    applyUrl: 'https://www.ether.fi/careers',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '8. @KoloHub - roles: Community Manager - location: Remote',  // caption KoloHub tanpa tautan
    company: 'KoloHub',  // perusahaan
    titles: ['Community Manager'],  // posisi
    location: 'Remote',  // lokasi
    applyUrl: null,  // tanpa tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '10. @AnodosFinance - roles: Quant Researcher - location: Remote - apply: https://anodos.finance/en/careers',  // caption AnodosFinance
    company: 'AnodosFinance',  // perusahaan
    titles: ['Quant Researcher'],  // posisi
    location: 'Remote',  // lokasi
    applyUrl: 'https://anodos.finance/en/careers',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '13. @falconfinance - roles: Protocol Engineer, Marketing Lead - location: Remote - apply: https://falcon.finance/careers',  // caption falconfinance
    company: 'falconfinance',  // perusahaan
    titles: ['Protocol Engineer', 'Marketing Lead'],  // dua posisi
    location: 'Remote',  // lokasi
    applyUrl: 'https://falcon.finance/careers',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '14. @Bitpanda - roles: Senior Backend Engineer - location: Europe / Dubai - apply: https://job-boards.greenhouse.io/bitpanda',  // caption Bitpanda
    company: 'Bitpanda',  // perusahaan
    titles: ['Senior Backend Engineer'],  // posisi
    location: 'Europe / Dubai',  // lokasi
    applyUrl: 'https://job-boards.greenhouse.io/bitpanda',  // tautan Greenhouse
    channel: 'public_ats',  // saluran ATS publik
  },
  {
    caption: '16. @coinbase - roles: Software Engineer - location: Global - apply: https://www.coinbase.com/careers/positions',  // caption coinbase
    company: 'coinbase',  // perusahaan
    titles: ['Software Engineer'],  // posisi
    location: 'Global',  // lokasi
    applyUrl: 'https://www.coinbase.com/careers/positions',  // tautan
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '18. Kraken / @Krak - roles: Security Engineer - location: Remote / Global - apply: https://jobs.ashbyhq.com/kraken.com/',  // caption Kraken dengan nama dan akun
    company: 'Kraken',  // perusahaan
    titles: ['Security Engineer'],  // posisi
    location: 'Remote / Global',  // lokasi
    applyUrl: 'https://jobs.ashbyhq.com/kraken.com/',  // tautan Ashby
    channel: 'public_ats',  // saluran ATS publik
  },
  {
    caption: '20. @eldoradoio - roles: Operations Associate - location: Bolivia / Argentina - apply: https://eldoradoio.notion.site/',  // caption eldoradoio
    company: 'eldoradoio',  // perusahaan
    titles: ['Operations Associate'],  // posisi
    location: 'Bolivia / Argentina',  // lokasi
    applyUrl: 'https://eldoradoio.notion.site/',  // tautan Notion
    channel: 'external_web',  // saluran web luar
  },
  {
    caption: '22. @BitgetWallet - roles: Product Manager - location: Global - apply: https://www.linkedin.com/company/bitget-wallet/jobs/',  // caption BitgetWallet
    company: 'BitgetWallet',  // perusahaan
    titles: ['Product Manager'],  // posisi
    location: 'Global',  // lokasi
    applyUrl: 'https://www.linkedin.com/company/bitget-wallet/jobs/',  // tautan LinkedIn
    channel: 'auth_portal',  // saluran portal berlogin
  },
]

// Perilaku: 11 caption X terbaca posisi, perusahaan, dan lokasinya; saluran sesuai jenis tautan.
test('E2E 26 Nov: 11 caption X terbaca posisi, perusahaan, dan lokasinya, tanpa nilai bawaan "Off-Portal"', () => {
  for (const fx of X_CAPTIONS) {  // tiap fixture
    const res = parse({ rawText: fx.caption })  // parse
    const label = fx.caption.slice(0, 30)  // label untuk pesan gagal
    assert.deepEqual(res.jobs.map((j) => j.title), fx.titles, label)  // posisi sesuai
    for (const job of res.jobs) {  // tiap kandidat
      assert.equal(job.company, fx.company, label)  // perusahaan sesuai
      assert.equal(job.location, fx.location, label)  // lokasi sesuai
      assert.equal(job.applyUrl, fx.applyUrl, label)  // tautan sesuai
      assert.equal(job.channel.channel === 'auth_portal' || job.channel.channel === fx.channel, true, `${label} kanal ${job.channel.channel}`)  // saluran sesuai jenis tautan
      assert.deepEqual(job.unreadFields, [], label)  // tidak ada bidang gagal dibaca
      assert.notEqual(job.title, 'Lowongan Off-Portal', label)  // judul bukan bawaan
      assert.notEqual(job.company, 'Perusahaan (Off-Portal)', label)  // perusahaan bukan bawaan
    }
  }
})

// Perilaku: "- apply: <url>" tidak bocor ke lokasi pada 10 caption yang punya tautan.
test('E2E 26 Nov: "- apply: <url>" tidak bocor ke lokasi pada 10 caption bertautan, dan tidak ada URL di bidang mana pun', () => {
  let withLink = 0  // penghitung caption bertautan
  for (const fx of X_CAPTIONS) {  // tiap fixture
    const res = parse({ rawText: fx.caption })  // parse
    for (const job of res.jobs) {  // tiap kandidat
      assert.doesNotMatch(job.location, /apply|https?:|www\./i, fx.caption)  // lokasi tanpa kata apply atau tautan
      assert.doesNotMatch(job.company, /https?:|apply/i, fx.caption)  // perusahaan bersih
      assert.doesNotMatch(job.title, /https?:|apply/i, fx.caption)  // posisi bersih
    }
    if (fx.applyUrl) withLink++  // hitung yang bertautan
  }
  assert.equal(withLink, 10)  // sepuluh caption bertautan
})

// Perilaku: caption yang sama sebagai beberapa baris (disalin dengan Enter) terbaca sama dengan satu baris.
test('caption yang sama sebagai beberapa baris (disalin dengan Enter) terbaca sama dengan versi sebaris', () => {
  const multi = ['10. @AnodosFinance', 'roles: Quant Researcher', 'location: Remote', 'apply: https://anodos.finance/en/careers'].join('\n')  // versi beberapa baris
  const a = parse({ rawText: multi }).jobs[0]  // hasil beberapa baris
  const b = parse({ rawText: X_CAPTIONS[4].caption }).jobs[0]  // hasil satu baris
  assert.equal(a.title, b.title)  // judul sama
  assert.equal(a.company, b.company)  // perusahaan sama
  assert.equal(a.location, b.location)  // lokasi sama
  assert.equal(a.applyUrl, b.applyUrl)  // tautan sama
})

// Perilaku: tautan lowongan LinkedIn lolos sebagai tautan tetapi dibatasi manual (tidak didukung worker dan ekstensi).
test('LinkedIn: tautan lowongan LinkedIn lolos sebagai tautan tetapi diberi peringatan lamar manual dan kanal manual-only', () => {
  const res = parse({ rawText: X_CAPTIONS[10].caption })  // caption BitgetWallet
  assert.equal(res.jobs.length, 1)  // satu kandidat
  const job = res.jobs[0]  // kandidat
  assert.equal(job.applyUrl, 'https://www.linkedin.com/company/bitget-wallet/jobs/')  // tautan LinkedIn
  assert.equal(job.channel.manualOnly, true)  // hanya manual
  assert.equal(job.channel.autoWorkerSupported, false)  // worker otomatis tidak mendukung
  assert.equal(job.channel.extensionSupported, false)  // ekstensi tidak mendukung
  assert.deepEqual(job.warnings, [LINKEDIN_MANUAL_APPLY_WARNING])  // peringatan LinkedIn manual
  assert.match(LINKEDIN_MANUAL_APPLY_WARNING, /manual/i)  // peringatan menyebut manual
  // Tidak digandakan di tingkat hasil.
  assert.equal(res.warnings.includes(LINKEDIN_MANUAL_APPLY_WARNING), false)
  // Lowongan non-LinkedIn tidak diberi peringatan itu.
  assert.deepEqual(parse({ rawText: X_CAPTIONS[1].caption }).jobs[0].warnings, [])
})

// Perilaku: Instagram: hanya tautan postingan dibalas tanpa kandidat, needsCaption, dan peringatan yang jelas.
test('Instagram: hanya link postingan -> tidak ada kandidat, needsCaption, pesan jelas, link bukan tautan lamaran', () => {
  const res = parse({ sourceUrl: 'https://www.instagram.com/p/DgH95gJmZos/', sourceType: 'off_portal_link' })  // hanya tautan Instagram
  assert.equal(res.needsCaption, true)  // perlu caption
  assert.deepEqual(res.jobs, [])  // tanpa kandidat
  assert.equal(res.socialPosts.length, 1)  // satu postingan sosial
  assert.equal(res.socialPosts[0].platform, 'instagram')  // platform Instagram
  assert.equal(res.warnings.length, 1)  // satu peringatan
  assert.match(res.warnings[0], /Instagram/)  // menyebut Instagram
  assert.match(res.warnings[0], /login/)  // menyebut login
  assert.match(res.warnings[0], /tempel/i)  // menyebut tempel caption
  assert.match(res.warnings[0], /bukan tautan lamaran/)  // menyebut bukan tautan lamaran
})

// Perilaku: X: hanya tautan postingan x.com atau twitter.com membutuhkan caption, bukan kandidat palsu.
test('X: hanya link postingan x.com / twitter.com -> needsCaption, bukan tautan lamaran', () => {
  for (const url of ['https://x.com/Nikitont/status/2125539436477792758?a=eAWn3mU7OqAnqPf0rXo&s=19', 'https://twitter.com/Nikitont/status/2125539436477792758']) {  // dua bentuk tautan X
    const res = parse({ sourceUrl: url, sourceType: 'off_portal_link' })  // parse
    assert.equal(res.needsCaption, true, url)  // perlu caption
    assert.equal(res.jobs.length, 0, url)  // tanpa kandidat
    assert.match(res.warnings[0], /X \(Twitter\)/, url)  // peringatan menyebut X (Twitter)
  }
})

// Perilaku: postingan sosial dengan caption: caption dibaca, tautan postingan hanya sumber (bukan tautan melamar).
test('postingan sosial + caption: caption dibaca, link postingan hanya sumber (tidak jadi applyUrl), tautan apply dari caption dipakai', () => {
  const res = parse({  // parse tautan Instagram dan caption
    sourceUrl: 'https://www.instagram.com/p/DgH95gJmZos/',  // tautan sumber
    rawText: [  // caption lowongan
      '🚀 PT Maju Digital sedang membuka lowongan!',  // perusahaan
      '📍 Lokasi: Bandung (Hybrid)',  // lokasi
      'Posisi:',  // daftar posisi
      '1. UI/UX Designer',  // posisi 1
      '2. Frontend Developer',  // posisi 2
      'Daftar di https://forms.gle/MajuDigital2026',  // tautan formulir
      '#loker #lowongankerja',  // tagar
    ].join('\n'),  // digabung
  })
  assert.equal(res.needsCaption, false)  // tidak perlu caption
  assert.deepEqual(res.jobs.map((j) => j.title), ['UI/UX Designer', 'Frontend Developer'])  // dua posisi
  for (const job of res.jobs) {  // tiap kandidat
    assert.equal(job.company, 'PT Maju Digital')  // perusahaan
    assert.equal(job.location, 'Bandung (Hybrid)')  // lokasi
    assert.equal(job.applyUrl, 'https://forms.gle/MajuDigital2026')  // tautan formulir, bukan tautan postingan
    assert.equal(job.formProvider, 'google_forms')  // penyedia Google Forms
  }
  assert.equal(res.socialPosts[0].platform, 'instagram')  // postingan tercatat sebagai sumber
  assert.match(res.warnings[0], /sumber saja/)  // peringatan sumber saja
  // Link IG tetap tercatat di acceptedUrls sebagai sumber, tetapi bukan tautan lamaran job mana pun.
  assert.equal(res.jobs.some((j) => j.applyUrl?.includes('instagram.com')), false)
})

// Perilaku: postingan sosial dengan caption tanpa tautan: applyUrl kosong, bukan tautan postingan; email dipakai.
test('postingan sosial + caption tanpa tautan: applyUrl kosong, bukan link postingan', () => {
  const res = parse({  // parse tautan X dan caption dengan email
    sourceUrl: 'https://x.com/Nikitont/status/2125539436477792758',  // tautan sumber
    rawText: 'Acme Labs is hiring a Backend Engineer. Kirim CV ke hr@acmelabs.id',  // caption dengan email melamar
  })
  assert.equal(res.jobs.length, 1)  // satu kandidat
  assert.equal(res.jobs[0].applyUrl, null)  // tanpa tautan melamar
  assert.equal(res.jobs[0].applyEmail, 'hr@acmelabs.id')  // email melamar terbaca
  assert.equal(res.jobs[0].title, 'Backend Engineer')  // judul
  assert.equal(res.jobs[0].company, 'Acme Labs')  // perusahaan
})

// Perilaku: tautan postingan LinkedIn (linkedin.com/posts) tanpa caption butuh caption dan peringatan manual; dengan caption tetap tanpa tautan melamar.
test('link postingan LinkedIn (linkedin.com/posts) tanpa caption: needsCaption + peringatan LinkedIn; dengan caption: peringatan sekali di tingkat hasil', () => {
  const url = 'https://www.linkedin.com/posts/acme_hiring-activity-123456'  // tautan postingan
  const bare = parse({ sourceUrl: url, sourceType: 'off_portal_link' })  // parse tanpa caption
  assert.equal(bare.needsCaption, true)  // perlu caption
  assert.equal(bare.socialPosts[0].platform, 'linkedin_post')  // platform postingan LinkedIn
  assert.equal(bare.warnings.includes(LINKEDIN_MANUAL_APPLY_WARNING), true)  // ada peringatan manual

  const withText = parse({ sourceUrl: url, rawText: 'Acme is hiring a Data Analyst\nLocation: Jakarta' })  // dengan caption
  assert.equal(withText.needsCaption, false)  // tidak perlu caption
  assert.equal(withText.jobs[0].applyUrl, null)  // tanpa tautan melamar
  assert.equal(withText.jobs[0].title, 'Data Analyst')  // judul
  assert.equal(withText.warnings.filter((w) => w === LINKEDIN_MANUAL_APPLY_WARNING).length, 1)  // peringatan manual tidak ganda
})

// Perilaku: detectSocialPostPlatform mengenali Instagram, X, Twitter, Facebook, dan postingan LinkedIn; lainnya null.
test('detectSocialPostPlatform: Instagram, X, Twitter, Facebook, LinkedIn posts; bukan situs karier atau halaman jobs LinkedIn', () => {
  assert.equal(detectSocialPostPlatform('https://www.instagram.com/p/abc/'), 'instagram')  // Instagram postingan
  assert.equal(detectSocialPostPlatform('https://instagram.com/reel/abc/'), 'instagram')  // Instagram reel
  assert.equal(detectSocialPostPlatform('https://x.com/a/status/1'), 'x')  // X
  assert.equal(detectSocialPostPlatform('https://mobile.twitter.com/a/status/1'), 'x')  // Twitter mobile
  assert.equal(detectSocialPostPlatform('https://www.facebook.com/groups/1/posts/2'), 'facebook')  // Facebook grup
  assert.equal(detectSocialPostPlatform('https://fb.watch/abc'), 'facebook')  // Facebook watch
  assert.equal(detectSocialPostPlatform('https://www.linkedin.com/posts/x_y'), 'linkedin_post')  // LinkedIn posts
  assert.equal(detectSocialPostPlatform('https://www.linkedin.com/feed/update/urn:li:activity:1'), 'linkedin_post')  // LinkedIn feed
  assert.equal(detectSocialPostPlatform('https://www.linkedin.com/jobs/view/123'), null)  // LinkedIn lowongan bukan postingan
  assert.equal(detectSocialPostPlatform('https://www.linkedin.com/company/acme/jobs/'), null)  // LinkedIn perusahaan bukan postingan
  assert.equal(detectSocialPostPlatform('https://www.kast.xyz/en/careers'), null)  // situs karier bukan sosial
  assert.equal(detectSocialPostPlatform('https://notx.com/a'), null)  // domain mirip bukan sosial
  assert.equal(detectSocialPostPlatform('javascript:alert(1)'), null)  // skema berbahaya
  assert.equal(isSocialPostUrl('https://jobs.lever.co/acme'), false)  // tautan ATS bukan postingan sosial
})

// Perilaku: ekstraksi: kalimat umum Indonesia dan Inggris tanpa label.
test('ekstraksi: kalimat umum Indonesia dan Inggris tanpa label', () => {
  const idn = parse({ rawText: 'PT Maju membuka lowongan Data Analyst. Kirim CV ke hr@maju.id\nPenempatan Surabaya' })  // kalimat Indonesia
  assert.equal(idn.jobs[0].title, 'Data Analyst')  // judul
  assert.equal(idn.jobs[0].company, 'PT Maju')  // perusahaan

  const en = parse({ rawText: '@acme is hiring a Senior Backend Engineer (remote) 🌍\nApply here: https://jobs.lever.co/acme/123' })  // kalimat Inggris
  assert.equal(en.jobs[0].title, 'Senior Backend Engineer (remote)')  // judul dengan keterangan
  assert.equal(en.jobs[0].company, 'acme')  // perusahaan dari akun
  assert.equal(en.jobs[0].location, 'Remote')  // lokasi
  assert.equal(en.jobs[0].applyUrl, 'https://jobs.lever.co/acme/123')  // tautan

  const phrase = parse({ rawText: 'Nusantara Studio is hiring!\nWe are looking for a Game Artist\nLocation: Yogyakarta' })  // frasa studio
  assert.equal(phrase.jobs[0].company, 'Nusantara Studio')  // perusahaan
  assert.equal(phrase.jobs[0].title, 'Game Artist')  // judul
  assert.equal(phrase.jobs[0].location, 'Yogyakarta')  // lokasi
})

// Perilaku: ekstraksi: "PT" di tengah kalimat, "join X as Role", dan baris tanpa informasi.
test('ekstraksi: PT di tengah kalimat, "join X as Role", dan baris tanpa kata jabatan tidak dijadikan judul', () => {
  const pt = parse({ rawText: 'Hi guys, PT Kreasi Nusantara lagi buka lowongan buat Fresh Graduate!\nPosisi: Marketing Staff\nLokasi: Jakarta Barat\nKirim CV ke recruitment@kreasi.co.id' }).jobs[0]  // kalimat dengan PT
  assert.equal(pt.company, 'PT Kreasi Nusantara')  // perusahaan
  assert.equal(pt.title, 'Marketing Staff')  // judul
  assert.equal(pt.location, 'Jakarta Barat')  // lokasi

  const join = parse({ rawText: "We're hiring! Join Tokopedia as Data Scientist\nRemote friendly\nhttps://careers.tokopedia.com/data-scientist" }).jobs[0]  // join X as Role
  assert.equal(join.title, 'Data Scientist')  // judul
  assert.equal(join.company, 'Tokopedia')  // perusahaan

  const greeting = parse({ rawText: 'Halo semuanya' }).jobs[0]  // hanya sapaan
  assert.equal(greeting.title, 'Lowongan Off-Portal')  // judul bawaan
  assert.deepEqual(greeting.unreadFields, ['title', 'company', 'location'])  // tiga bidang belum terbaca
})

// Perilaku: ekstraksi: bagian Posisi dengan butir bernomor tetap jalan, butir "Hiring Manager" tidak dibuang.
test('ekstraksi: bagian Posisi dengan butir bernomor tetap jalan, butir "Hiring Manager" tidak dianggap header', () => {
  const res = parse({  // parse
    rawText: ['PT Sinar Karya', 'Posisi:', '1. Hiring Manager', '2. Staff Admin', 'Lokasi: Solo', 'Kirim CV ke hr@sinar.id'].join('\n'),
  })
  assert.deepEqual(res.jobs.map((j) => j.title), ['Hiring Manager', 'Staff Admin'])  // posisi dari butir
  assert.equal(res.jobs[0].company, 'PT Sinar Karya')  // perusahaan
  assert.equal(res.jobs[0].location, 'Solo')  // lokasi
})

// Perilaku: splitRoleList: koma di dalam kurung dan "UI/UX" tidak memecah; singkatan tidak dipotong.
test('splitRoleList: koma di dalam kurung dan "UI/UX" tidak memecah; singkatan Sr. tidak memotong kalimat', () => {
  assert.deepEqual(splitRoleList('Backend Engineer (Rust, Go), UI/UX Designer; Sr. Product Manager'), [  // daftar dengan kurung dan garis miring
    'Backend Engineer (Rust, Go)',  // dengan kurung
    'UI/UX Designer',  // UI/UX
    'Sr. Product Manager',  // singkatan
  ])
  assert.deepEqual(splitRoleList('Admin Gudang. Wajib bayar biaya administrasi'), ['Admin Gudang'])  // titik pemisah kalimat lain
  assert.deepEqual(splitRoleList('and Designer, dan Analyst'), ['Designer', 'Analyst'])  // kata sambung di awal dibuang
})

// Perilaku: extractRoleTitles: sepuluh posisi paling banyak, duplikat dibuang.
test('extractRoleTitles: sepuluh posisi paling banyak, duplikat dibuang', () => {
  const many = `roles: ${Array.from({ length: 14 }, (_, i) => `Role Number ${i + 1}`).join(', ')}, Role Number 1`  // empat belas posisi
  const titles = extractRoleTitles(many)  // ambil judul
  assert.equal(titles.length, 10)  // sepuluh
  assert.equal(new Set(titles).size, 10)  // unik
})

// Perilaku: cleanLocationValue membuang URL, ekor apply, email, dan tagar.
test('cleanLocationValue: membuang URL, ekor apply, email, dan tagar', () => {
  assert.equal(cleanLocationValue('Remote - apply: https://x.example/jobs'), 'Remote')  // URL di ekor
  assert.equal(cleanLocationValue('Global / Remote / US / Europe - apply: https://www.kast.xyz/en/careers'), 'Global / Remote / US / Europe')  // ekor apply panjang
  assert.equal(cleanLocationValue('Jakarta, apply via https://acme.id'), 'Jakarta')  // apply via tautan
  assert.equal(cleanLocationValue('Remote (apply via link)'), 'Remote')  // apply via link dalam kurung
  assert.equal(cleanLocationValue('Bandung #loker'), 'Bandung')  // tagar
  assert.equal(cleanLocationValue('apply: https://acme.id'), '')  // hanya apply: kosong
})

// Perilaku: lokasi: sebaris dengan koma, kota dikenal, dan nilai bawaan Indonesia bila tak ada.
test('lokasi: sebaris dengan koma, kota dikenal, dan nilai bawaan Indonesia ditandai belum terbaca', () => {
  assert.equal(parse({ rawText: 'Acme is hiring a Cashier. Location: Jakarta, apply: https://acme.id/jobs' }).jobs[0].location, 'Jakarta')  // lokasi berlabel
  const city = parse({ rawText: 'Dibutuhkan Kasir segera di Surabaya' }).jobs[0]  // kota dikenal dari kalimat
  assert.equal(city.location, 'Surabaya')  // kota terbaca
  const none = parse({ rawText: 'Kirim lamaran ke hr@acme.id' }).jobs[0]  // tanpa lokasi
  assert.equal(none.location, 'Indonesia')  // bawaan Indonesia
  assert.deepEqual(none.unreadFields.sort(), ['company', 'location', 'title'].sort())  // bidang belum terbaca
})

// Perilaku: perusahaan: nama dari tautan lamaran hanya cadangan terakhir; host umum tidak jadi perusahaan.
test('perusahaan: nama dari tautan lamaran hanya cadangan terakhir; host generik tidak dipakai', () => {
  assert.equal(companyFromUrl('https://job-boards.greenhouse.io/bitpanda'), 'Bitpanda')  // Greenhouse
  assert.equal(companyFromUrl('https://jobs.ashbyhq.com/kraken.com/'), 'Kraken')  // Ashby
  assert.equal(companyFromUrl('https://eldoradoio.notion.site/'), 'Eldoradoio')  // Notion
  assert.equal(companyFromUrl('https://apply.ethena.fi/jobs'), 'Ethena')  // subdomain apply
  assert.equal(companyFromUrl('https://www.acme.co.id/karir'), 'Acme')  // situs sendiri
  assert.equal(companyFromUrl('https://forms.gle/abc'), null)  // formulir umum: null
  assert.equal(companyFromUrl('https://bit.ly/abc'), null)  // pemendek tautan: null
  assert.equal(companyFromUrl('https://www.instagram.com/p/abc/'), null)  // sosial: null
  assert.equal(companyFromUrl('https://www.linkedin.com/company/x/jobs/'), null)  // LinkedIn: null

  const linkOnly = parse({ sourceUrl: 'https://www.coinbase.com/careers/positions', sourceType: 'off_portal_link' })  // hanya tautan karier
  assert.equal(linkOnly.jobs[0].company, 'Coinbase')  // perusahaan dari tautan
  assert.deepEqual(linkOnly.jobs[0].unreadFields, ['title', 'location'])  // judul dan lokasi belum terbaca
  // Teks eksplisit selalu menang atas tautan.
  assert.equal(parse({ rawText: 'Perusahaan: PT Contoh Jaya\nPosisi: Admin\napply: https://www.coinbase.com/careers' }).jobs[0].company, 'PT Contoh Jaya')
})

// Perilaku: perusahaan: "lowongan di Surabaya" tidak menjadikan kota sebagai perusahaan.
test('perusahaan: "lowongan di Surabaya" tidak menjadikan kota sebagai perusahaan', () => {
  const res = parse({ rawText: 'Lowongan kerja di Surabaya\nPosisi: Kasir' })  // parse
  assert.equal(res.jobs[0].company, 'Perusahaan (Off-Portal)')  // perusahaan bawaan
  assert.equal(res.jobs[0].location, 'Surabaya')  // lokasi kota
})

/**
 * Tiga caption contoh UAT (fiktif) dari Skripsi/UAT-Peserta/bahan-contoh/caption-contoh.md, disalin persis.
 * Temuan production (deploy 36b6303): judul "KERJA — WE'RE HIRING!", perusahaan berisi label FIKTIF dan lokasi,
 * caption 2 hanya menghasilkan satu kandidat "kandidat".
 */
const UAT_CAPTION_1 = `[FIKTIF, untuk uji]
LOWONGAN KERJA — WE'RE HIRING! 🚀

PT Mentari Digital Nusantara (FIKTIF, untuk uji) membuka kesempatan untuk posisi:
📌 Junior Business Analyst
📍 Lokasi: Yogyakarta (Hybrid)

Kualifikasi singkat:
- Lulusan S1 Sistem Informasi / Teknik Informatika / bidang terkait
- Terbiasa menyusun dokumentasi kebutuhan, spreadsheet, dan alur proses bisnis
- Komunikatif dan teliti

Kirim lamaranmu lewat formulir berikut:
https://docs.google.com/forms/d/e/1FAIpQLSfzKLZN3xcWABE9LHyuOzAeS7nd67TmSQ8WMJJnuPA4GfArbQ/viewform

#lokerjogja #lowongankerja #FIKTIFuntukUji`

// Fixture caption contoh UAT 2: tiga butir posisi dengan email melamar.
const UAT_CAPTION_2 = `[FIKTIF, untuk uji]
OPEN RECRUITMENT — Studio Kreasi Harmoni (FIKTIF, untuk uji)

Kami mencari kandidat untuk bergabung di tim kami (Penempatan: Sleman, Yogyakarta / Remote):
1. Admin Operasional (Full-time)
2. Social Media Specialist (Full-time)
3. Junior QA Tester (Kontrak / Magang)

Kirim CV terbaru ke email: rekrutmen-fiktif@example.com
Subjek email: [Nama Posisi] - [Nama Lengkap]
Catatan: Data di atas sepenuhnya FIKTIF, untuk uji UAT.`

// Fixture caption contoh UAT 3: tanpa tautan atau email, melamar lewat DM.
const UAT_CAPTION_3 = `[FIKTIF, untuk uji]
Dicari cepat! Staff Admin & Kasir Operasional di Kopi Ruang Kerja (FIKTIF, untuk uji).
Lokasi: Yogyakarta (Di kantor, shift pagi/siang).
Diutamakan yang rapi mengurus rekap harian & stok.

Yang minat langsung DM untuk apply ya! ✨
(FIKTIF, untuk uji)`

// Perilaku: caption contoh 1: header promosi bukan posisi; posisi dari baris sesudahnya; formulir terbaca.
test('UAT caption 1: header promosi bukan posisi; posisi dari baris sesudah pembuka, perusahaan tanpa label, lokasi terpisah', () => {
  const res = parse({ rawText: UAT_CAPTION_1 })  // parse
  assert.equal(res.jobs.length, 1)  // satu kandidat
  const job = res.jobs[0]  // kandidat
  assert.equal(job.title, 'Junior Business Analyst')  // judul
  assert.equal(job.company, 'PT Mentari Digital Nusantara')  // perusahaan
  assert.equal(job.location, 'Yogyakarta (Hybrid)')  // lokasi
  assert.equal(job.formProvider, 'google_forms')  // penyedia formulir
  assert.match(job.applyUrl ?? '', /^https:\/\/docs\.google\.com\/forms\/d\/e\/1FAIpQLSfzKLZN3xcWABE9LHyuOzAeS7nd67TmSQ8WMJJnuPA4GfArbQ\/viewform$/)  // tautan formulir Google
  assert.deepEqual(job.unreadFields, [])  // semua bidang terbaca
})

// Perilaku: caption contoh 2: tiga butir daftar menjadi tiga kandidat dengan perusahaan dan lokasi yang sama.
test('UAT caption 2: tiga butir daftar menjadi tiga kandidat dengan perusahaan dan lokasi yang sama', () => {
  const res = parse({ rawText: UAT_CAPTION_2.replace('example.com', 'studiokreasi.co.id') })  // email diganti domain uji
  assert.deepEqual(res.jobs.map((j) => j.title), ['Admin Operasional', 'Social Media Specialist', 'Junior QA Tester'])  // tiga posisi
  for (const job of res.jobs) {  // tiap kandidat
    assert.equal(job.company, 'Studio Kreasi Harmoni')  // perusahaan
    assert.equal(job.location, 'Sleman, Yogyakarta / Remote')  // lokasi
    assert.equal(job.sourceGroupId, res.sourceGroupId)  // satu kelompok sumber
    assert.deepEqual(job.unreadFields, [])  // semua bidang terbaca
  }
  assert.equal(new Set(res.jobs.map((j) => j.publicationFingerprint)).size, 3)  // sidik jari unik
})

// Perilaku: caption contoh 2: email apply dikenali sebagai kanal email untuk setiap kandidat (selain domain placeholder).
test('UAT caption 2: email apply dikenali sebagai kanal email untuk setiap kandidat (domain bukan placeholder)', () => {
  for (const domain of ['studiokreasi.co.id', 'studiokreasi.test', 'harmoni.id']) {  // beberapa domain uji
    const res = parse({ rawText: UAT_CAPTION_2.replace('example.com', domain) })  // parse
    assert.equal(res.jobs.length, 3)  // tiga kandidat
    for (const job of res.jobs) {  // tiap kandidat
      assert.equal(job.applyEmail, `rekrutmen-fiktif@${domain}`)  // email terbaca
      assert.equal(job.channel.channel, 'email_direct')  // kanal email langsung
      assert.equal(job.channel.emailApplySupported, true)  // dukungan email
      assert.equal(job.applyUrl, null)  // tanpa tautan
    }
  }
})

// Perilaku: caption contoh 2 dengan domain contoh: domain placeholder sengaja diabaikan.
test('UAT caption 2 dengan @example.com: domain placeholder sengaja diabaikan (IGNORED_EMAIL_DOMAINS), tetap tiga kandidat', () => {
  const res = parse({ rawText: UAT_CAPTION_2 })  // parse
  assert.equal(res.jobs.length, 3)  // tiga kandidat
  assert.equal(res.jobs[0].applyEmail, null)  // tanpa email
  assert.notEqual(res.jobs[0].channel.channel, 'email_direct')  // bukan kanal email
  assert.equal(res.jobs[0].company, 'Studio Kreasi Harmoni')  // perusahaan tetap terbaca
})

// Perilaku: caption contoh 3: tanpa tautan atau email tetap kanal buntu (tidak ada saluran otomatis).
test('UAT caption 3: tanpa tautan atau email tetap kanal buntu (tidak ada tautan, email, atau WhatsApp)', () => {
  const res = parse({ rawText: UAT_CAPTION_3 })  // parse
  assert.equal(res.jobs.length, 1)  // satu kandidat
  const job = res.jobs[0]  // kandidat
  assert.equal(job.applyUrl, null)  // tanpa tautan
  assert.equal(job.applyEmail, null)  // tanpa email
  assert.equal(job.whatsappUrl, null)  // tanpa WhatsApp
  assert.equal(job.channel.channel, 'external_web')  // kanal web luar
  assert.equal(job.channel.autoWorkerSupported, false)  // worker otomatis tidak didukung
  assert.equal(job.channel.emailApplySupported, false)  // email tidak didukung
  assert.equal(job.title, 'Staff Admin & Kasir Operasional')  // judul
  assert.equal(job.company, 'Kopi Ruang Kerja')  // perusahaan
  assert.equal(job.location, 'Yogyakarta (Di kantor, shift pagi/siang)')  // lokasi
})

// Perilaku: header promosi tidak pernah menjadi posisi; posisi diambil dari baris sesudahnya.
test('header promosi: tidak pernah jadi posisi, dan posisi diambil dari baris sesudah header atau pola yang jelas', () => {
  const headers = [  // daftar header promosi
    'LOWONGAN KERJA',  // header kapital
    "WE'RE HIRING!",  // header Inggris
    'HIRING!',  // header singkat
    'OPEN RECRUITMENT',  // header rekrutmen
    'DIBUTUHKAN SEGERA',  // header Indonesia
    'INFO LOKER',  // header info
    'LOWONGAN KERJA — WE\'RE HIRING! 🚀',  // header dengan emoji
    'We are hiring',  // header Inggris huruf kecil
  ]
  for (const header of headers) {  // tiap header
    assert.deepEqual(extractRoleTitles(header), ['Lowongan Off-Portal'], header)  // sendirian: judul bawaan
    assert.deepEqual(extractRoleTitles(`${header}\nJunior Business Analyst\nLokasi: Bandung`), ['Junior Business Analyst'], header)  // dengan posisi di baris berikutnya
  }
  assert.deepEqual(extractRoleTitles("WE'RE HIRING!\nBackend Engineer\nFrontend Engineer\nLokasi: Remote"), ['Backend Engineer', 'Frontend Engineer'])  // dengan posisi lain
  assert.deepEqual(extractRoleTitles('LOWONGAN KERJA Barista\nPT Kopi Senja'), ['Barista'])  // header sebaris dengan posisi
  assert.deepEqual(extractRoleTitles('Position: QA Engineer'), ['QA Engineer'])  // dengan kata Position
  assert.deepEqual(extractRoleTitles('Dibutuhkan: Staff Admin, Kasir'), ['Staff Admin', 'Kasir'])  // dengan kata Dibutuhkan
  assert.deepEqual(extractRoleTitles('DIBUTUHKAN SEGERA:\n1. Staff Admin\n2. Kasir\nKualifikasi:\n1. Jujur\n2. Rajin'), ['Staff Admin', 'Kasir'])  // daftar bernomor
  assert.deepEqual(extractRoleTitles('We are hiring! 🚀\n🔹 Backend Engineer\n🔹 Data Analyst\n📍 Jakarta'), ['Backend Engineer', 'Data Analyst'])  // dengan emoji
})

// Perilaku: multi-posisi: butir bernomor atau berbutir dipecah per kandidat, maksimal sepuluh.
test('multi-posisi: butir bernomor atau berbutir dipecah per kandidat, maksimal 10, jenis pekerjaan dalam kurung dibuang', () => {
  const bulleted = extractRoleTitles('Kami membuka lowongan untuk posisi:\n- Admin Gudang (Full-time)\n- Kasir (Part-time)\n• Barista (Magang)\nLokasi: Solo')  // teks berbutir
  assert.deepEqual(bulleted, ['Admin Gudang', 'Kasir', 'Barista'])  // tiga posisi

  const many = extractRoleTitles(`Posisi yang dibuka:\n${Array.from({ length: 14 }, (_, i) => `${i + 1}. Staff Role ${i + 1}`).join('\n')}`)  // daftar panjang
  assert.equal(many.length, 10)  // sepuluh
  assert.equal(many[9], 'Staff Role 10')  // yang terakhir

  // Parenthesis yang bukan jenis pekerjaan tetap bagian dari nama posisi.
  assert.deepEqual(extractRoleTitles('Posisi:\n1. Backend Engineer (Rust, Go)\n2. Data Analyst (Remote)'), ['Backend Engineer (Rust, Go)', 'Data Analyst'])

  // Daftar umum yang bukan posisi (tugas, syarat) tidak dianggap lowongan.
  assert.deepEqual(extractRoleTitles('Kami mencari tenaga baru untuk tim kami:\n1. Menyusun laporan\n2. Menjaga toko'), ['Lowongan Off-Portal'])
})

// Perilaku: perusahaan: label dalam kurung (FIKTIF, lokasi, mode kerja) dibuang dari nama.
test('perusahaan: label dalam kurung (FIKTIF, lokasi, mode kerja) dibuang dari nama, dan nama kota bukan perusahaan', () => {
  const company = (text: string) => parse({ rawText: text }).jobs[0].company  // pembantu: ambil perusahaan
  assert.equal(company('PT Mentari Digital Nusantara (FIKTIF, untuk uji) membuka lowongan Data Analyst'), 'PT Mentari Digital Nusantara')  // label FIKTIF
  assert.equal(company('Perusahaan: Acme Studio (Jakarta, Hybrid)\nPosisi: Kasir'), 'Acme Studio')  // lokasi dan mode kerja
  assert.equal(company('PT Maju Jaya (Persero) membuka lowongan Kasir'), 'PT Maju Jaya (Persero)')  // gelar Persero dipertahankan
  assert.equal(company('Lowongan Kerja - PT Maju Jaya (Jakarta, Hybrid)\nPosisi: Data Analyst'), 'PT Maju Jaya')  // awalan lowongan kerja
  assert.equal(company('Lowongan Kerja - Studio Kreasi (FIKTIF)\nPosisi: Data Analyst'), 'Studio Kreasi')  // label FIKTIF
  assert.equal(company('OPEN RECRUITMENT\nPosisi: Data Analyst'), 'Perusahaan (Off-Portal)')  // tanpa perusahaan: bawaan
  assert.equal(company('Dibutuhkan Kasir di Jakarta Selatan'), 'Perusahaan (Off-Portal)')  // lokasi bukan perusahaan
  assert.equal(parse({ rawText: 'Dibutuhkan Kasir di Jakarta Selatan' }).jobs[0].location, 'Jakarta')  // lokasi tetap terbaca
})

// Perilaku: lokasi: kurung tutup tanpa pasangan dan titik akhir kalimat tidak ikut terbawa.
test('lokasi: kurung tutup tanpa pasangan dan titik akhir kalimat tidak ikut', () => {
  assert.equal(cleanLocationValue('Sleman, Yogyakarta / Remote):'), 'Sleman, Yogyakarta / Remote')  // kurung tutup sisa
  assert.equal(cleanLocationValue('Yogyakarta (Di kantor, shift pagi/siang).'), 'Yogyakarta (Di kantor, shift pagi/siang)')  // kurung berisi keterangan
  assert.equal(cleanLocationValue('Yogyakarta (Hybrid)'), 'Yogyakarta (Hybrid)')  // kurung biasa
})

// Perilaku: rute POST /off-portal/parse: tautan IG saja menghasilkan 200 needsCaption tanpa kandidat; caption X dibaca.
test('rute POST /off-portal/parse: link IG saja -> 200 needsCaption tanpa kandidat; peringatan rute dan parser digabung', async () => {
  const app = Fastify()  // aplikasi
  app.addHook('preHandler', async (req) => {  // pengait sebelum handler
    if (req.headers['x-test-user']) (req as any).user = { id: String(req.headers['x-test-user']) }  // pengguna dari header uji
  })
  await app.register(jobRoutes, { prefix: '/api/jobs' })  // daftarkan rute lowongan
  await app.ready()  // siap
  try {  // try/finally
    const ig = await app.inject({  // kirim tautan Instagram
      method: 'POST',  // metode POST
      url: '/api/jobs/off-portal/parse',  // alamat rute
      headers: { 'x-test-user': 'u1' },  // pengguna uji
      payload: { sourceUrl: 'https://www.instagram.com/p/DgH95gJmZos/' },  // isi permintaan
    })
    assert.equal(ig.statusCode, 200, ig.body)  // 200 OK
    const body = ig.json()  // isi balasan
    assert.equal(body.needsCaption, true)  // perlu caption
    assert.deepEqual(body.jobs, [])  // tanpa kandidat
    assert.equal(body.socialPosts[0].platform, 'instagram')  // platform Instagram
    assert.match(body.warnings[0], /Instagram/)  // peringatan menyebut Instagram

    const cap = await app.inject({  // kirim tautan X dengan caption
      method: 'POST',  // metode POST
      url: '/api/jobs/off-portal/parse',  // alamat rute
      headers: { 'x-test-user': 'u1' },  // pengguna uji
      payload: { sourceUrl: 'https://x.com/Nikitont/status/2125539436477792758', rawText: X_CAPTIONS[0].caption },  // isi permintaan
    })
    assert.equal(cap.statusCode, 200, cap.body)  // 200 OK
    const capBody = cap.json()  // isi balasan
    assert.equal(capBody.needsCaption, false)  // tidak perlu caption
    assert.deepEqual(capBody.jobs.map((j: any) => j.title), ['Software Engineer', 'Product Designer'])  // posisi dari caption
    assert.equal(capBody.jobs[0].applyUrl, 'https://www.kast.xyz/en/careers')  // tautan melamar dari caption
    assert.equal(capBody.warnings.length, 1)  // satu peringatan
    assert.match(capBody.warnings[0], /sumber saja/)  // peringatan sumber saja
  } finally {
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: simpan: tautan postingan sosial dari klien lama tidak pernah disimpan sebagai external_url.
test('save: tautan postingan sosial dari klien lama tidak pernah disimpan sebagai external_url', async () => {
  const inserted: any[] = []  // baris yang disisipkan
  const db: any = {  // database palsu
    from() {  // tiruan from
      return {  // objek
        select() {  // tiruan select
          const q: any = { eq: () => q, limit: () => Promise.resolve({ data: [], error: null }) }  // rantai
          return q  // kembalikan
        },
        insert(payload: any) {  // tiruan insert
          inserted.push(payload)  // catat
          return { select: () => Promise.resolve({ data: [{ id: 'priv-1', ...payload }], error: null }) }  // balas sukses
        },
      }
    },
  }
  const res = await savePrivateOffPortalJobs(  // simpan dua lowongan
    db,  // database
    'user-1',  // pengguna
    [  // daftar lowongan
      { title: 'Backend Engineer', company: 'Acme', location: 'Remote', description: 'x', sourceType: 'off_portal_caption', applyUrl: 'https://www.instagram.com/p/DgH95gJmZos/' },  // lowongan dengan tautan postingan sosial
      { title: 'Data Analyst', company: 'Acme', location: 'Remote', description: 'y', sourceType: 'off_portal_caption', applyUrl: 'https://jobs.lever.co/acme/1' },  // lowongan dengan tautan lamaran asli
    ],
    NOW,  // waktu tetap
  )
  assert.equal(res.saved, true)  // tersimpan
  assert.equal(inserted.length, 2)  // dua baris
  assert.equal(inserted[0].external_url, null)  // tautan sosial tidak disimpan
  assert.equal(inserted[1].external_url, 'https://jobs.lever.co/acme/1')  // tautan asli disimpan
})

// UAT-015 (3 Des 2026): teks lowongan Ashby Bjak apa adanya (posting API `bjakcareer`, 57f33e54-...), baris pertama
// "Applied AI Engineer - BJAK". Sebelumnya kalimat badan "We are looking for applied AI engineers ..." menang.
test('UAT-015: baris judul "<Jabatan> - <Perusahaan>" di awal teks didahulukan dari kalimat badan', async () => {
  // Perilaku: fixture halaman Ashby nyata: judul dibaca dari teks halaman.
  const { readFileSync } = await import('node:fs')  // baca fixture
  const text = readFileSync(new URL('./fixtures/off-portal/ashby-bjak-applied-ai-engineer.txt', import.meta.url), 'utf8')  // teks halaman
  assert.deepEqual(extractRoleTitles(text), ['Applied AI Engineer'])  // judul
  assert.deepEqual(extractRoleTitles('Applied AI Engineer @ BJAK\nWe are looking for applied AI engineers to build things.'), ['Applied AI Engineer'])  // judul dari pola @
  assert.deepEqual(extractRoleTitles('Data Analyst at Acme\nKirim CV ke hr@acme.id'), ['Data Analyst'])  // judul dari pola at
  // Baris pertama tanpa kata jabatan tetap memakai jalur lama.
  assert.deepEqual(extractRoleTitles('Info Loker - Jakarta\nPT Maju sedang mencari Staff Admin.'), extractRoleTitles('Info Loker\nPT Maju sedang mencari Staff Admin.'))
})

// STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-extract.test.ts, tests/off-portal-page-fetch.test.ts) | E2E BELUM
test('UAT-015 (a): tautan saja tanpa pengambil halaman tetap berjudul bawaan; dengan HTML asli Ashby judulnya terbaca', async () => {
  // Perilaku: parser dengan pengambil halaman: tautan Ashby saja menghasilkan judul dan perusahaan dari halaman.
  const { createJobPageFetcher } = await import('../services/off-portal-page-fetch.js')  // impor pengambil halaman
  const { parseOffPortalPostingWithAi } = await import('../services/off-portal-ingest.service.js')  // impor parser dengan AI
  const { readFileSync } = await import('node:fs')  // impor pembaca file
  const url = 'https://jobs.ashbyhq.com/bjakcareer/57f33e54-bac9-411f-9125-8793025bfa24'  // tautan Ashby
  const html = readFileSync(new URL('./fixtures/off-portal-pages/ashby-bjakcareer-applied-ai-engineer.html', import.meta.url), 'utf8')  // HTML fixture
  const before = parse({ sourceUrl: url, sourceType: 'off_portal_link' })  // tanpa pengambil halaman
  assert.equal(before.jobs[0].title, 'Lowongan Off-Portal')  // judul bawaan
  assert.equal(before.jobs[0].company, 'Bjakcareer')  // perusahaan dari subdomain
  const pageFetch = createJobPageFetcher({  // pengambil halaman palsu
    fetchImpl: (async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch,  // fetch palsu membalas HTML
    dnsLookup: async () => [{ address: '93.184.216.34' }],  // DNS publik palsu
  })
  const after = await parseOffPortalPostingWithAi({ sourceUrl: url, sourceType: 'off_portal_link' }, NOW, { pageFetch })  // dengan pengambil halaman
  assert.equal(after.jobs[0].title, 'Applied AI Engineer')  // judul dari halaman
  assert.equal(after.jobs[0].company, 'BJAK')  // perusahaan dari halaman
})
