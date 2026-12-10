// FILE TES: mcp/__tests__/normalizers.test.ts. Menguji fungsi normalisasi tiap sumber lowongan (mcp/<sumber>/index.ts) dan utilitas mcp/shared/utils.ts.
// Normalisasi = mengubah bentuk respons mentah tiap portal (field-nya beda-beda) menjadi satu bentuk JobPosting yang seragam, seperti API Resource di Laravel.
// Jenis: tes unit murni. Input adalah fixture kecil yang meniru bentuk respons asli; tidak ada jaringan. Cara menjalankan: `npx tsx --test mcp/__tests__/normalizers.test.ts`.
import { test } from 'node:test'  // test dari node:test (konsep: lihat aggregation.test.ts)
import assert from 'node:assert/strict'  // assert strict
import { normalizeKalibrrJob } from '../kalibrr/index.js'  // normalizer Kalibrr
import { normalizeJobStreetItem } from '../jobstreet/index.js'  // normalizer JobStreet (format SEEK v5)
import { normalizeGlintsJob } from '../glints/index.js'  // normalizer Glints
import { normalizeSmartRecruitersPosting, extractSmartRecruitersDescription } from '../smartrecruiters/index.js'  // normalizer SmartRecruiters + pengambil deskripsinya
import { normalizeGreenhouseJob } from '../greenhouse/index.js'  // normalizer Greenhouse
import { normalizeLeverPosting } from '../lever/index.js'  // normalizer Lever
import { normalizeAshbyJob } from '../ashby/index.js'  // normalizer Ashby
import { normalizeWorkableJob } from '../workable/index.js'  // normalizer Workable
import { htmlToText, matchScoreOf, matchesKeywords, matchesLocation, relevanceScore } from '../shared/utils.js'  // utilitas: HTML ke teks, skor kecocokan, pencocok kata kunci/lokasi, skor relevansi

/**
 * Uji normalisasi dengan fixture yang meniru bentuk respons asli tiap sumber
 * (field-field yang dipakai sama dengan dokumentasi/verifikasi di header tiap klien).
 * Jalankan: npm run test:portals
 */

// TES: Kalibrr: URL kanonik, lokasi dari google_location, deskripsi HTML diubah ke teks.
test('Kalibrr: URL kanonik, lokasi dari google_location, deskripsi HTML -> teks', () => {
  // Data mentah mirip respons Kalibrr (id, nama, perusahaan, lokasi, deskripsi HTML).
  const j = normalizeKalibrrJob({
    id: 272750, name: 'Data Analyst', slug: 'data-analyst',
    company: { name: 'PT Contoh Data', code: 'pt-contoh-data' },
    google_location: { address_components: { city: 'Jakarta Selatan', region: 'DKI Jakarta', country: 'Indonesia' } },
    activation_date: '2026-09-30T01:15:55.510103+00:00', is_work_from_home: false,
    description: '<p>Analyze data with <b>SQL</b> &amp; Python</p>', qualifications: '<ul><li>S1</li></ul>',
  })!
  assert.equal(j.url, 'https://www.kalibrr.com/c/pt-contoh-data/jobs/272750/data-analyst')  // URL disusun dari kode perusahaan + id + slug
  assert.equal(j.location, 'Jakarta Selatan, DKI Jakarta, Indonesia')  // lokasi gabungan kota, provinsi, negara
  assert.match(j.description, /SQL & Python/)  // HTML dan entitas (&amp;) menjadi teks biasa
  assert.equal(j.platform, 'kalibrr')  // platform diisi 'kalibrr'
  assert.equal(normalizeKalibrrJob({ id: 1 }), null)  // data tak lengkap (tanpa judul/perusahaan) menghasilkan null
})

// TES: JobStreet (SEEK v5): URL /id/job/<id>, perusahaan dari advertiser, tipe kerja dipetakan.
test('JobStreet (SEEK v5): URL /id/job/<id>, perusahaan dari advertiser, tipe kerja', () => {
  // Data mentah mirip respons SEEK.
  const j = normalizeJobStreetItem({
    id: '92996157', title: 'Facility Engineer',
    advertiser: { id: '1', description: 'PT YOFC International Indonesia' }, companyName: 'YOFC',
    locations: [{ label: 'Karawang, Jawa Barat', countryCode: 'ID' }],
    listingDate: '2026-06-29T02:53:00Z', teaser: 'Maintain facility', bulletPoints: ['BPJS', 'Bonus'],
    workTypes: ['Kontrak/Temporer'], workArrangements: { data: [{ id: '1', label: { text: 'On-site' } }] },
  })!
  assert.equal(j.url, 'https://id.jobstreet.com/id/job/92996157')  // URL lowongan dibentuk dari id
  assert.equal(j.company, 'PT YOFC International Indonesia')  // nama perusahaan memakai deskripsi advertiser (bukan companyName singkat)
  assert.equal(j.job_type, 'contract')  // "Kontrak/Temporer" dipetakan ke 'contract'
  assert.equal(j.work_type, 'on-site')  // "On-site" dipetakan ke 'on-site'
})

// TES: Glints: URL opportunities dan gaji terformat.
test('Glints: URL opportunities, gaji terformat', () => {
  // Data mentah mirip respons GraphQL Glints.
  const j = normalizeGlintsJob({
    id: 'abc-123', title: 'Frontend Developer', company: { name: 'PT Glints Test', brandName: 'GT' },
    city: { name: 'Jakarta' }, country: { code: 'ID', name: 'Indonesia' },
    salaries: [{ salaryType: 'BASIC', salaryMode: 'MONTH', minAmount: 8000000, maxAmount: 12000000, CurrencyCode: 'IDR' }],
    createdAt: '2026-09-20T00:00:00Z',
  })!
  assert.equal(j.url, 'https://glints.com/id/opportunities/jobs/abc-123')  // URL dibentuk dari id
  assert.equal(j.location, 'Jakarta, Indonesia')  // lokasi = kota, negara
  assert.match(j.salary_range ?? '', /IDR 8\.000\.000 - 12\.000\.000/)  // gaji tampil dengan pemisah ribuan titik gaya Indonesia
})

// TES: SmartRecruiters: URL publik dari id + nama, deskripsi dari jobAd.sections.
test('SmartRecruiters: URL publik & deskripsi dari jobAd.sections', () => {
  // Data mentah mirip respons SmartRecruiters.
  const j = normalizeSmartRecruitersPosting({
    id: '743999740452897', name: 'DevOps Engineer (Jakarta office)',
    company: { identifier: 'MCPayment', name: 'MCPayment' },
    location: { city: 'Jakarta', country: 'id', fullLocation: 'Jakarta, Indonesia', remote: false },
    releasedDate: '2026-09-01T00:00:00.000Z', typeOfEmployment: { label: 'Full-time' }, department: { label: 'Tech' },
  }, 'MCPayment')!
  assert.equal(j.url, 'https://jobs.smartrecruiters.com/MCPayment/743999740452897-devops-engineer-jakarta-office')  // URL memuat id dan slug dari nama
  assert.ok(matchesLocation(j.location, 'Indonesia'))  // lokasi lolos filter "Indonesia"
  const d = extractSmartRecruitersDescription({ jobAd: { sections: { jobDescription: { text: '<p>Kubernetes &amp; AWS</p>' } } } })  // ambil deskripsi dari struktur jobAd
  assert.equal(d, 'Kubernetes & AWS')  // HTML diubah ke teks
})

// TES: Greenhouse: konten HTML yang ter-escape didekode lalu dibersihkan.
test('Greenhouse: konten HTML ter-escape didekode', () => {
  // Data mentah mirip respons Greenhouse (content berupa HTML ter-escape).
  const j = normalizeGreenhouseJob({
    id: 7641034, title: 'Lead - Content Planner', location: { name: 'Jakarta, Indonesia' },
    absolute_url: 'https://job-boards.greenhouse.io/acommerce/jobs/7641034', updated_at: '2026-09-01T00:00:00Z',
    content: '&lt;p&gt;Plan content &amp;amp; campaigns&lt;/p&gt;',
  }, 'acommerce', 'aCommerce')!
  assert.equal(j.description, 'Plan content & campaigns')  // HTML ganda-escape menjadi teks biasa
  assert.equal(j.company, 'aCommerce')  // nama perusahaan dari argumen ke-3
})

// TES: Lever, Ashby, Workable: lokasi dan URL benar.
test('Lever / Ashby / Workable: field lokasi & URL benar', () => {
  // Data mentah mirip respons Lever.
  const l = normalizeLeverPosting({
    id: 'b166560d', text: 'Solutions Consultant - Indonesia', categories: { location: 'Jakarta', commitment: 'Full-time' },
    descriptionPlain: 'Consult clients', lists: [{ text: 'Requirements', content: '<li>3 years SaaS</li>' }],
    hostedUrl: 'https://jobs.lever.co/insiderone/b166560d', applyUrl: 'https://jobs.lever.co/insiderone/b166560d/apply', createdAt: 1790000000000,
  }, 'insiderone')!
  assert.equal(l.apply_url, 'https://jobs.lever.co/insiderone/b166560d/apply')  // URL formulir lamaran Lever
  assert.deepEqual(l.requirements, ['3 years SaaS'])  // requirements diambil dari daftar HTML

  // Data mentah mirip respons Ashby (lokasi utama + lokasi sekunder).
  const a = normalizeAshbyJob({
    id: 'e4ca8151', title: 'Account Development Rep (Bahasa Indonesia)', location: 'Singapore',
    secondaryLocations: [{ location: 'Jakarta' }], workplaceType: 'Hybrid', employmentType: 'FullTime',
    descriptionPlain: 'Prospect accounts', publishedAt: '2026-09-10T00:00:00Z', jobUrl: 'https://jobs.ashbyhq.com/kong/e4ca8151',
  }, 'kong')!
  assert.equal(a.location, 'Singapore, Jakarta')  // lokasi digabung dengan lokasi sekunder
  assert.equal(a.work_type, 'hybrid')  // "Hybrid" menjadi 'hybrid'

  // Data mentah mirip respons Workable.
  const w = normalizeWorkableJob({
    title: 'QA Engineer', shortcode: 'ABC123', shortlink: 'https://apply.workable.com/j/ABC123',
    city: 'Jakarta', country: 'Indonesia', telecommuting: false, published_on: '2026-09-01', description: '<p>Test apps</p>',
  }, 'contoh')!
  assert.equal(w.location, 'Jakarta, Indonesia')  // lokasi kota, negara
  assert.equal(w.url, 'https://apply.workable.com/j/ABC123')  // URL dari shortlink
})

// TES: saringan kata kunci/lokasi dan skor relevansi bersifat deterministik (input sama, hasil sama).
test('Filter & skor relevansi deterministik', () => {
  const job = { title: 'Senior Data Analyst', description: 'SQL, Python, Tableau dashboard untuk tim bisnis' }  // lowongan contoh
  assert.ok(matchesKeywords(job, 'data analyst'))  // kueri cocok
  assert.ok(!matchesKeywords(job, 'frontend developer'))  // kueri tak cocok ditolak
  assert.ok(matchesLocation('Jakarta Selatan, DKI Jakarta', 'Indonesia'))  // lokasi Jakarta cocok dengan "Indonesia"
  assert.ok(!matchesLocation('Singapore', 'Indonesia'))  // Singapore tidak cocok
  const r = relevanceScore(job, 'data analyst', ['SQL', 'Excel'])  // skor relevansi dengan skill SQL dan Excel
  // kata kunci di judul: 2 token x3 = 6; skill SQL cocok (2), Excel tidak (0) -> 8/10 = 80
  assert.equal(r.score, 80)  // skor 80
  assert.deepEqual(r.matchedSkills, ['sql'])  // skill yang cocok: sql saja
  assert.equal(htmlToText('<b>a</b>&nbsp;b'), 'a b')  // HTML dan &nbsp; menjadi teks biasa
})

// TES: rumus match_score: bobot judul 3, deskripsi 1, skill 2; hasil bulat 0-100; null bila tak ada dasar penilaian.
test('Rumus match_score: bobot judul 3, deskripsi 1, skill 2; hasil bulat 0-100; null tanpa dasar penilaian', () => {
  const job = { title: 'Senior Data Analyst', description: 'SQL, Python, Tableau dashboard untuk tim bisnis' }  // lowongan contoh
  // "data analyst" (2 token, keduanya di judul) = 6 dari 6; skill SQL cocok = 2, Excel tidak = 0 dari 4 -> 8/10
  const a = relevanceScore(job, 'data analyst', ['SQL', 'Excel'])  // relevansi dengan kata kunci dan skill
  assert.equal(a.maxWeight, 10)  // bobot maksimum 10
  assert.equal(matchScoreOf(a), 80)  // skor 80
  // token hanya di deskripsi berbobot 1: "tableau" (deskripsi) 1 dari 3 -> 33
  const b = relevanceScore(job, 'tableau')  // hanya satu token di deskripsi
  assert.equal(b.maxWeight, 3)  // bobot maksimum 3
  assert.equal(matchScoreOf(b), 33)  // skor 33
  // tanpa kata kunci dan tanpa skill: tidak ada yang dibandingkan -> null (bukan 0)
  assert.equal(matchScoreOf(relevanceScore(job, '', [])), null)  // tanpa kata kunci dan skill: null
  // ada dasar tetapi tidak ada yang cocok -> 0
  assert.equal(matchScoreOf(relevanceScore(job, 'akuntansi', [])), 0)  // ada dasar tetapi tak cocok: 0
  // jepitan
  assert.equal(matchScoreOf({ score: 130, maxWeight: 4 }), 100)  // skor di atas batas dijepit ke 100
  assert.equal(matchScoreOf({ score: -3, maxWeight: 4 }), 0)  // skor negatif dijepit ke 0
  assert.equal(matchScoreOf({ score: Number.NaN, maxWeight: 4 }), null)  // NaN menjadi null
})

// TES: Dealls: URL dari slug+perusahaan, lokasi kota+negara, tipe kerja camelCase, status non-aktif dibuang; permintaan dibatasi 50.
test('Dealls: URL slug~company, lokasi kota+negara, tipe kerja camelCase, status non-aktif dibuang', async () => {
  const { normalizeDeallsJob, DeallsMCPClient } = await import('../dealls/index.js')  // impor dinamis (dimuat saat tes jalan)
  // Data mentah mirip respons Dealls.
  const base = {
    id: '6af5a981178a2d0012976e9e',
    slug: 'key-account-specialist-modern-trade-1',
    role: 'Key Account Specialist (Modern Trade)',
    employmentTypes: ['partTime'],
    workplaceType: 'remote',
    publishedAt: '2026-11-12T11:56:49.366Z',
    status: 'active',
    country: { name: 'Indonesia' },
    city: { name: 'Jakarta Selatan' },
    company: { name: 'PT Putera Mahkota Indonesia', slug: 'pmi-hair--beauty' },
  }
  const j = normalizeDeallsJob(base)!  // normalisasi
  assert.equal(j.url, 'https://dealls.com/loker/key-account-specialist-modern-trade-1~pmi-hair--beauty')  // URL memakai pola slug~perusahaan
  assert.equal(j.company, 'PT Putera Mahkota Indonesia')  // nama perusahaan
  assert.equal(j.location, 'Jakarta Selatan, Indonesia, Remote')  // lokasi + tanda Remote
  assert.equal(j.job_type, 'part-time')  // 'partTime' menjadi 'part-time'
  assert.equal(j.work_type, 'remote')  // tipe kerja remote
  assert.equal(j.platform, 'dealls')  // platform
  assert.equal(normalizeDeallsJob({ ...base, status: 'closed' }), null)  // status closed dibuang (null)
  assert.equal(normalizeDeallsJob({ id: '1' }), null)  // data tak lengkap null

  const client = new DeallsMCPClient()  // klien Dealls asli
  let called = ''  // menampung URL yang diminta
  ;(client as any).fetch = async (u: string) => {  // ganti fetch jaringan dengan fungsi palsu (tipe any karena field protected)
    called = u  // catat URL
    return { data: { docs: [base], totalDocs: 1, totalPages: 1, page: 1 } }  // balasan palsu satu dokumen
  }
  const res = await client.searchJobs({ keywords: 'accountant', limit: 100, page: 2 })  // cari "accountant" halaman 2 dengan limit 100
  assert.equal(res.success, true)  // sukses
  assert.equal(res.data.jobs.length, 1)  // satu lowongan
  const q = new URL(called).searchParams  // baca parameter query dari URL yang diminta
  assert.equal(q.get('search'), 'accountant')  // kata kunci diteruskan
  assert.equal(q.get('page'), '2')  // halaman diteruskan
  assert.equal(q.get('limit'), '50') // dibatasi 50
})

// TES: Kalibrr: permintaan mengunci country=Indonesia dan memetakan nomor halaman ke offset.
test('Kalibrr: permintaan mengunci country=Indonesia dan memetakan halaman ke offset', async () => {
  const { KalibrrMCPClient } = await import('../kalibrr/index.js')  // impor dinamis
  const client = new KalibrrMCPClient()  // klien asli
  let called = ''  // menampung URL yang diminta
  ;(client as any).fetch = async (u: string) => {  // fetch palsu
    called = u  // catat URL
    return { jobs: [], count: 0 }  // balasan kosong
  }
  const res = await client.searchJobs({ keywords: 'akuntan', limit: 50, page: 3 })  // cari halaman 3 limit 50
  assert.equal(res.success, true)  // sukses
  const q = new URL(called).searchParams  // parameter URL yang diminta
  assert.equal(q.get('country'), 'Indonesia')  // negara selalu Indonesia
  assert.equal(q.get('text'), 'akuntan')  // kata kunci diteruskan
  assert.equal(q.get('offset'), '100')  // offset = (halaman-1) x limit = 100
  assert.equal(q.get('limit'), '50')  // limit 50
})

// TES: Greenhouse: jenis pekerjaan dari judul, bukan dari kata "international"/"partner" di deskripsi.
test('Greenhouse: tipe pekerjaan dari judul, bukan dari kata international/partner di deskripsi', () => {
  // Dasar data mentah (lokasi, URL, tanggal) dan konten yang menyesatkan.
  const base = { location: { name: 'Remote - United States' }, absolute_url: 'https://job-boards.greenhouse.io/reddit/jobs/1', updated_at: '2026-11-19T00:00:00Z' }
  const content = '&lt;p&gt;We partner with international and internal teams across the company.&lt;/p&gt;'
  assert.equal(normalizeGreenhouseJob({ ...base, id: 1, title: 'Frontend Engineer, Ads', content }, 'reddit')!.job_type, 'full-time')  // judul biasa: full-time
  assert.equal(normalizeGreenhouseJob({ ...base, id: 2, title: 'Software Engineering Intern', content }, 'reddit')!.job_type, 'internship')  // judul "Intern": internship
  assert.equal(normalizeGreenhouseJob({ ...base, id: 3, title: 'Part-time Tutor', content }, 'reddit')!.job_type, 'part-time')  // judul "Part-time": part-time
  assert.equal(normalizeGreenhouseJob({ ...base, id: 4, title: 'Contract Designer', content }, 'reddit')!.job_type, 'contract')  // judul "Contract": contract
})

// TES: Greenhouse: halaman karier perusahaan diganti formulir embed Greenhouse; URL Greenhouse dipakai apa adanya.
test('Greenhouse: halaman karier perusahaan diganti formulir embed Greenhouse; URL Greenhouse dipakai apa adanya', () => {
  // Data mentah dengan absolute_url di situs perusahaan.
  const j = normalizeGreenhouseJob({
    id: 7131726, title: 'Strategic Account Executive', location: { name: 'Jakarta, Indonesia' },
    absolute_url: 'https://careers.datadoghq.com/detail/7131726/?gh_jid=7131726', updated_at: '2026-11-20T00:00:00Z', content: '',
  }, 'datadog', 'Datadog')!
  assert.equal(j.apply_url, 'https://job-boards.greenhouse.io/embed/job_app?for=datadog&token=7131726')  // URL formulir disusun dari papan dan id
  assert.equal(j.url, 'https://careers.datadoghq.com/detail/7131726/?gh_jid=7131726')  // URL lowongan tetap alamat asli
  const gh = normalizeGreenhouseJob({ id: 1, title: 'T', absolute_url: 'https://job-boards.greenhouse.io/reddit/jobs/1' }, 'reddit')!  // URL yang sudah Greenhouse
  assert.equal(gh.apply_url, 'https://job-boards.greenhouse.io/reddit/jobs/1')  // dipakai apa adanya
  // Papan atau id yang aneh tidak dipakai menyusun URL: jatuh ke absolute_url.
  const bad = normalizeGreenhouseJob({ id: 'x/../1', title: 'T', absolute_url: 'https://careers.example.com/1' }, 'a b')!  // papan/id aneh tidak dipakai menyusun URL
  assert.equal(bad.apply_url, 'https://careers.example.com/1')  // jatuh ke absolute_url
})
