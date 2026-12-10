// Tes unit: penilaian lowongan hybrid C1 (services/job-ranking.service.ts rankJobC1) dan pengurutan di services/job-aggregation.service.ts.
// Jenis: unit murni (lowongan sintetis, waktu dibekukan). Jalan: `npx tsx --test tests/job-ranking.test.ts`.
// Konsep: skor = gabungan kecocokan (fit), kesegaran, gaji, dan tipe kerja dengan bobot yang dijumlah 1,0; faktor yang datanya kosong dikeluarkan dan bobotnya dibagi ulang ke yang lain.
import test from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { C1_RANKING_WEIGHTS, rankJobC1 } from '../services/job-ranking.service.ts'  // bobot dan fungsi penilaian
import { aggregateJobs } from '../services/job-aggregation.service.ts'  // agregasi hasil dari banyak portal lalu diurutkan
import { mcpRegistry } from '../services/mcp-registry.ts'  // registry adapter portal
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'  // kelas dasar adapter dan tipe

const NOW = Date.parse('2026-11-24T12:00:00Z')  // waktu acuan tetap
const hoursAgo = (h: number) => new Date(NOW - h * 3600 * 1000).toISOString()  // helper: waktu N jam lalu
const daysAgo = (d: number) => new Date(NOW - d * 24 * 3600 * 1000).toISOString()  // helper: waktu N hari lalu

// Perilaku: bobot C1 selalu berjumlah 1,0.
// Dicegah: perubahan bobot yang membuat skor melewati 100 atau tidak adil.
test('C1 ranking weights: bobot Catatan 29 menjumlah 1.0 secara konsisten', () => {
  const sum = C1_RANKING_WEIGHTS.fit + C1_RANKING_WEIGHTS.freshness + C1_RANKING_WEIGHTS.salary + C1_RANKING_WEIGHTS.workType  // jumlah empat bobot
  assert.ok(Math.abs(sum - 1.0) < 1e-9)  // harapan: jumlah 1,0 (toleransi pembulatan)
})

// Perilaku: sinonim Indonesia/Inggris dikenali ("analis data" cocok "Data Analyst", "k8s" cocok Kubernetes).
// Dicegah: lowongan berbahasa Inggris tidak ditemukan oleh kata kunci berbahasa Indonesia.
test('C1 sinonim ID/EN: kueri "analis data" mengenali judul Inggris "Data Analyst" + sinonim "k8s" / "Kubernetes"', () => {
  const bilingualJob: JobPosting = {  // lowongan Data Analyst
    id: 'j-syn',  // lowongan sintetis yang cocok dengan keahlian Kubernetes
    title: 'Data Analyst',
    company: 'PT Data',
    location: 'Jakarta, Indonesia',
    description: 'Membangun dashboard dan klaster Kubernetes untuk analitik.',  // deskripsi memuat kata kunci Kubernetes
    posted_at: hoursAgo(6),
    url: 'https://example.test/syn',
  }
  const unrelatedJob: JobPosting = {  // lowongan tidak relevan (desainer grafis)
    id: 'j-other',  // lowongan pembanding yang tidak relevan
    title: 'Graphic Designer',
    company: 'PT Kreatif',
    location: 'Jakarta, Indonesia',
    description: 'Desain banner promosi.',  // deskripsi tidak memuat keahlian pengguna
    posted_at: hoursAgo(6),
    url: 'https://example.test/other',
  }

  const rSyn = rankJobC1(bilingualJob, { keywords: 'analis data', skills: ['k8s'], location: 'Jakarta', nowMs: NOW })  // nilai lowongan yang relevan
  const rOther = rankJobC1(unrelatedJob, { keywords: 'analis data', skills: ['k8s'], location: 'Jakarta', nowMs: NOW })  // nilai lowongan tidak relevan

  assert.ok(rSyn.score > rOther.score + 30)  // harapan: yang relevan unggul lebih dari 30 poin
  assert.ok(rSyn.matchedSynonyms.length >= 1)  // harapan: ada sinonim terdeteksi
  assert.ok(rSyn.matchedSkills.includes('k8s'))  // harapan: skill k8s cocok
  assert.ok(rSyn.reasons.some((s) => /sinonim/i.test(s)))  // harapan: alasan menyebut sinonim
})

// Perilaku: pengulangan kata di deskripsi (keyword stuffing) tidak mengalahkan kecocokan judul yang asli (saturasi BM25).
// Dicegah: iklan spam dengan kata kunci diulang-ulang naik ke peringkat teratas.
test('C1 saturasi BM25: pengulangan kata di deskripsi tidak mengalahkan kecocokan judul yang asli', () => {
  const titleMatch: JobPosting = {  // lowongan dengan judul cocok
    id: 'real',  // lowongan nyata: judul dan deskripsi sama-sama relevan
    title: 'Backend Engineer',
    company: 'PT Nyata',
    location: 'Jakarta, Indonesia',
    description: 'Membangun layanan API dengan Node.js dan PostgreSQL.',
    posted_at: daysAgo(1),  // baru diposting kemarin
    url: 'https://example.test/real',
  }
  const keywordSpam: JobPosting = {  // lowongan spam: judul tidak cocok, deskripsi mengulang kata kunci 20 kali
    id: 'spam',  // lowongan spam: judul tak cocok
    title: 'Administrative Assistant',
    company: 'PT Spam',
    location: 'Jakarta, Indonesia',
    description: Array(20).fill('backend engineer api').join(' '),  // deskripsi diisi kata kunci berulang (keyword stuffing)
    posted_at: daysAgo(1),
    url: 'https://example.test/spam',
  }

  const realRes = rankJobC1(titleMatch, { keywords: 'backend engineer', skills: ['PostgreSQL'], location: 'Jakarta', nowMs: NOW })  // nilai yang asli
  const spamRes = rankJobC1(keywordSpam, { keywords: 'backend engineer', skills: ['PostgreSQL'], location: 'Jakarta', nowMs: NOW })  // nilai yang spam

  assert.ok(realRes.score > spamRes.score, `real (${realRes.score}) harus menang melawan keyword stuffing (${spamRes.score})`)  // harapan: yang asli menang
  assert.ok(realRes.breakdown.fit !== null && spamRes.breakdown.fit !== null)  // harapan: fit keduanya ada
  assert.ok(realRes.breakdown.fit > spamRes.breakdown.fit)  // harapan: fit yang asli lebih tinggi
})

// Perilaku: kesegaran, penalti senioritas, dan faktor lokasi bekerja pada daftar lowongan sintetis.
test('C1 freshness, penalti seniority mismatch, dan faktor lokasi di daftar lowongan sintetis', () => {
  const ctx = {  // konteks pengguna: kata kunci, skill, lokasi, level junior, gaji, remote
    keywords: 'software engineer',  // kata kunci pencarian pengguna
    skills: ['TypeScript', 'React'],  // keahlian pengguna
    location: 'Jakarta',
    experienceLevels: ['junior'],  // level pengalaman yang dicari
    desiredSalary: 10_000_000,  // gaji yang diinginkan
    workTypes: ['remote'],  // tipe kerja yang dicari
    nowMs: NOW,  // waktu acuan tetap
  }

  const idealFresh: JobPosting = {  // lowongan ideal dan baru
    id: 'ideal',  // lowongan ideal: cocok di semua sinyal
    title: 'Junior Software Engineer',
    company: 'PT Cocok',
    location: 'Jakarta, Indonesia',
    work_type: 'remote',  // remote sesuai keinginan
    description: 'TypeScript & React app',
    salary_min: 9_000_000,  // rentang gaji mencakup gaji yang diinginkan
    salary_max: 12_000_000,
    posted_at: hoursAgo(4),  // baru diposting 4 jam lalu
    url: 'https://example.test/1',
  }
  const staleNoSalary: JobPosting = {  // lowongan lama tanpa gaji
    id: 'stale',  // lowongan basi: sama tetapi tanpa gaji
    title: 'Junior Software Engineer',
    company: 'PT Lama',
    location: 'Jakarta, Indonesia',
    work_type: 'on-site',  // on-site tidak sesuai remote
    description: 'TypeScript & React app',
    posted_at: daysAgo(45),  // diposting 45 hari lalu
    url: 'https://example.test/2',
  }
  const seniorMismatch: JobPosting = {  // lowongan senior (tidak cocok level junior)
    id: 'senior',  // lowongan terlalu senior
    title: 'Lead Software Engineer',
    company: 'PT Lead',
    location: 'Jakarta, Indonesia',
    work_type: 'remote',
    description: 'TypeScript & React',
    salary_min: 20_000_000,  // gaji jauh di atas harapan
    salary_max: 30_000_000,
    posted_at: hoursAgo(4),
    url: 'https://example.test/3',
  }
  const wrongCityOnsite: JobPosting = {  // lowongan kota lain on-site
    id: 'wrong-loc',  // lowongan di kota lain
    title: 'Junior Software Engineer',
    company: 'PT Luar',
    location: 'Surabaya, Indonesia',
    work_type: 'on-site',  // on-site di kota lain
    description: 'TypeScript & React',
    posted_at: hoursAgo(4),
    url: 'https://example.test/4',
  }

  const rIdeal = rankJobC1(idealFresh, ctx)  // nilai keempat
  const rStale = rankJobC1(staleNoSalary, ctx)  // nilai lowongan basi
  const rSenior = rankJobC1(seniorMismatch, ctx)  // nilai lowongan terlalu senior
  const rLoc = rankJobC1(wrongCityOnsite, ctx)  // nilai lowongan kota salah

  assert.ok(rIdeal.score >= 85 && rIdeal.score <= 100)  // harapan: lowongan ideal bernilai tinggi
  assert.ok(rIdeal.score > rStale.score)  // harapan: lebih tinggi daripada yang lama
  assert.ok(rIdeal.score > rSenior.score)  // harapan: lebih tinggi daripada yang senior
  assert.ok(rIdeal.score > rLoc.score)  // harapan: lebih tinggi daripada lokasi salah
  assert.equal(rSenior.breakdown.seniorityPenalty, 25)  // harapan: penalti senioritas 25
  assert.equal(rLoc.breakdown.locationFactor, 0.55)  // harapan: faktor lokasi 0,55
  for (const r of [rIdeal, rStale, rSenior, rLoc]) {  // semua skor valid
    assert.ok(Number.isInteger(r.score) && r.score >= 0 && r.score <= 100)  // harapan: skor bilangan bulat 0 sampai 100
    assert.ok(Array.isArray(r.reasons) && r.reasons.length >= 2)  // harapan: ada alasan minimal dua
  }
})

// Perilaku: aggregateJobs mengurutkan dengan skor hybrid C1 dan menyertakan alasan skor.
// Dicegah: hasil pencarian tidak terurut sesuai profil, atau alasan skor hilang di layar.
test('aggregateJobs mengurutkan hasil dengan skor hybrid C1 dan menyertakan score_reasons & scoreReasons', async () => {
  class SyntheticBoard extends BaseMCPClient {  // portal tiruan
    name = 'synth-c1'  // nama
    baseUrl = 'https://synth.c1.test'  // alamat
    displayName = 'Synthetic C1'  // nama tampilan
    kind = 'board' as const  // jenis board
    async searchJobs(): Promise<MCPResponse> {  // searchJobs: kembalikan dua lowongan
      return {  // MCP palsu mengembalikan dua lowongan
        success: true,
        data: {
          jobs: [  // daftar lowongan
            {
              id: 'old-lead',  // lowongan lama dan senior
              title: 'Principal Backend Developer',
              company: 'PT Old',
              location: 'Surabaya, Indonesia',
              work_type: 'on-site',  // on-site di kota lain
              description: 'Backend APIs',
              posted_at: daysAgo(40),  // diposting 40 hari lalu
              url: 'https://synth.c1.test/old-lead',
            },
            {
              id: 'fresh-junior',  // lowongan segar dan junior
              title: 'Junior Backend Developer',
              company: 'PT Fresh',
              location: 'Jakarta, Indonesia',
              work_type: 'remote',  // remote
              description: 'Node.js PostgreSQL APIs',
              salary_min: 8_000_000,  // rentang gaji
              salary_max: 11_000_000,
              posted_at: hoursAgo(5),  // diposting 5 jam lalu
              url: 'https://synth.c1.test/fresh-junior',
            },
          ],
        },
      }
    }
    async getJobDetails(): Promise<MCPResponse> {  // detail tidak dipakai
      return { success: false, error: 'n/a' }  // gagal palsu
    }
  }

  mcpRegistry.register('synth-c1', new SyntheticBoard())  // daftarkan portal tiruan
  const agg = await aggregateJobs({  // jalankan agregasi
    keywords: 'backend developer',  // kata kunci uji
    skills: ['Node.js', 'Postgres'],
    location: 'any',  // lokasi bebas
    platforms: ['synth-c1'],  // platform MCP palsu
    experienceLevels: ['junior'],
    workTypes: ['remote'],
    nowMs: NOW,  // waktu acuan tetap
  })

  assert.equal(agg.jobs.length, 2)  // harapan: dua lowongan
  assert.equal(agg.jobs[0].id, 'fresh-junior')  // harapan: junior yang baru dan remote di atas
  assert.ok((agg.jobs[0].rank_score ?? 0) > (agg.jobs[1].rank_score ?? 0))  // harapan: skor urut menurun
  assert.ok(Array.isArray(agg.jobs[0].score_reasons) && agg.jobs[0].score_reasons.length >= 3)  // harapan: ada alasan skor
  assert.deepEqual(agg.jobs[0].scoreReasons, agg.jobs[0].score_reasons)  // harapan: dua nama field alasan sama isinya
})

// ───────────────────────────────────────────── GAP-11: skor jujur saat data kosong

// Perilaku: tanpa kata kunci dan skill, skor dan fit bernilai null, bukan 50.
// Dicegah: angka 50 palsu menyesatkan pengguna seolah ada penilaian.
test('GAP-11: tanpa kata kunci dan tanpa skill, score dan breakdown.fit bernilai null, bukan 50', () => {
  const job: JobPosting = {  // lowongan
    id: 'no-input',  // lowongan tanpa masukan pencarian
    title: 'Backend Engineer',
    company: 'Acme',
    location: 'Jakarta',
    description: 'Node.js dan PostgreSQL',  // deskripsi cocok keahlian
    posted_at: hoursAgo(3),
    url: 'https://example.test/no-input',
  }
  const r = rankJobC1(job, { keywords: '', skills: [], location: 'Jakarta', nowMs: NOW })  // nilai tanpa dasar penilaian
  assert.equal(r.score, null)  // harapan: skor null
  assert.equal(r.breakdown.fit, null)  // harapan: fit null
  assert.deepEqual(r.matchedKeywords, [])  // harapan: tidak ada kata kunci cocok
  assert.deepEqual(r.matchedSkills, [])  // harapan: tidak ada skill cocok
  assert.ok(r.reasons.some((s) => /belum cukup/i.test(s)), JSON.stringify(r.reasons))  // harapan: alasan menyebut data belum cukup
  assert.ok(!r.reasons.some((s) => /50%/.test(s)))  // harapan: tidak menyebut 50%
})

// Perilaku: lowongan tanpa judul, deskripsi, syarat, dan skill membuat skor null walau kueri diisi.
test('GAP-11: judul, deskripsi, requirements, dan skills kosong membuat score null walau kueri diisi', () => {
  const empty: JobPosting = {  // lowongan kosong
    id: 'empty-text',  // lowongan tanpa judul dan deskripsi
    company: 'Acme',
    location: 'Jakarta',
    posted_at: hoursAgo(3),
    url: 'https://example.test/empty-text',
  }
  const r = rankJobC1(empty, { keywords: 'backend engineer', skills: ['Node.js'], location: 'Jakarta', nowMs: NOW })  // nilai
  assert.equal(r.score, null)  // harapan: skor null
  assert.equal(r.breakdown.fit, null)  // harapan: fit null
  assert.ok(r.reasons.some((s) => /belum cukup/i.test(s)))  // harapan: alasan data belum cukup
})

// Perilaku: gaji tidak tercantum membuat komponen gaji null dan bobot dibagi ulang tanpa NaN.
test('GAP-11: gaji tidak tercantum membuat breakdown.salary null dan bobot didistribusikan ulang tanpa NaN', () => {
  const job: JobPosting = {  // lowongan tanpa gaji
    id: 'no-salary',  // lowongan tanpa gaji
    title: 'Backend Engineer',
    company: 'Acme',
    location: 'Jakarta',
    work_type: 'remote',  // remote
    description: 'Node.js dan PostgreSQL',
    posted_at: hoursAgo(3),
    url: 'https://example.test/no-salary',
  }
  const r = rankJobC1(job, { keywords: 'backend engineer', skills: ['Node.js'], location: 'Jakarta', nowMs: NOW })  // nilai
  assert.equal(r.breakdown.salary, null)  // harapan: gaji null
  assert.equal(r.breakdown.weights, '0.78/0.17/0.00/0.06')  // harapan: bobot efektif 0.78/0.17/0.00/0.06
  assert.ok(r.breakdown.fit !== null && r.breakdown.fit > 0)  // harapan: fit ada dan positif
  assert.ok(typeof r.score === 'number' && Number.isFinite(r.score) && r.score > 0 && r.score <= 100)  // harapan: skor bilangan terhingga 1 sampai 100
  assert.ok(r.reasons.some((s) => /gaji belum tercantum/i.test(s)))  // harapan: alasan menyebut gaji belum tercantum

  const withSalary = rankJobC1({ ...job, salary_min: 10_000_000, salary_max: 15_000_000 }, { keywords: 'backend engineer', skills: ['Node.js'], location: 'Jakarta', nowMs: NOW })  // dengan gaji
  assert.equal(withSalary.breakdown.weights, '0.70/0.15/0.10/0.05')  // harapan: bobot lengkap

  const noBasis = rankJobC1(job, { keywords: '', skills: [], location: 'Jakarta', nowMs: NOW })  // tanpa dasar penilaian
  assert.equal(noBasis.breakdown.salary, null)  // harapan: gaji null
  assert.equal(noBasis.score, null)  // harapan: skor null
})

// Perilaku: agregasi mengurutkan lowongan berskor angka di atas yang berskor null.
test('GAP-11: agregasi mengurutkan lowongan berskor numerik di atas lowongan berskor null', async () => {
  class Gap11Board extends BaseMCPClient {  // portal tiruan
    name = 'gap11-null'  // nama
    baseUrl = 'https://gap11.test'  // alamat
    displayName = 'Gap 11 Board'  // nama tampilan
    kind = 'board' as const  // jenis board
    async searchJobs(): Promise<MCPResponse> {  // searchJobs: lowongan kosong dan lowongan berskor
      return {  // MCP palsu kedua
        success: true,
        data: {
          jobs: [  // daftar lowongan
            {
              id: 'gap11-empty',  // lowongan tanpa teks
              company: 'Acme',
              location: 'Jakarta, Indonesia',
              posted_at: hoursAgo(1),
              url: 'https://gap11.test/empty',
            },
            {  // lowongan dengan teks
              id: 'gap11-scored',
              title: 'Backend Engineer',
              company: 'Acme',
              location: 'Jakarta, Indonesia',
              description: 'Node.js dan PostgreSQL',
              posted_at: daysAgo(10),  // diposting 10 hari lalu
              url: 'https://gap11.test/scored',
            },
          ],
        },
      }
    }
    async getJobDetails(): Promise<MCPResponse> {  // detail tidak dipakai
      return { success: false, error: 'n/a' }
    }
  }
  mcpRegistry.register('gap11-null', new Gap11Board())  // daftarkan portal
  const agg = await aggregateJobs({  // jalankan agregasi
    keywords: 'backend engineer',  // kata kunci uji
    skills: ['Node.js'],
    location: 'any',
    platforms: ['gap11-null'],  // platform MCP palsu
    nowMs: NOW,
  })
  assert.equal(agg.jobs.length, 2)  // harapan: dua lowongan
  assert.equal(agg.jobs[0].id, 'gap11-scored')  // harapan: yang berskor di atas
  assert.ok(typeof agg.jobs[0].rank_score === 'number' && Number.isFinite(agg.jobs[0].rank_score))  // harapan: rank_score berupa angka
  assert.equal(agg.jobs[1].rank_score, null)  // harapan: yang null di bawah
})

// ───────────────────────────────────────────── 47.3 P1-04: tanggal terbit dan tipe kerja kosong tidak dikarang

const baseNoDates: JobPosting = {  // lowongan dasar tanpa tanggal
  id: 'p104',  // lowongan kecil untuk uji batas
  title: 'Backend Engineer',
  company: 'Acme',
  location: 'Jakarta',
  description: 'Node.js dan PostgreSQL',  // deskripsi memuat keahlian
  url: 'https://example.test/p104',
}
const p104Ctx = { keywords: 'backend engineer', skills: ['Node.js'], location: 'Jakarta', nowMs: NOW }  // konteks dasar

// Perilaku: posted_at kosong atau tidak valid membuat kesegaran null dan bobotnya dibagi ulang; skor sama dengan fit.
// Dicegah: lowongan tanpa tanggal dihukum angka sintetis.
test('P1-04: posted_at kosong atau tidak valid membuat breakdown.freshness null dan bobotnya didistribusikan ulang', () => {
  for (const posted_at of [undefined, '', 'bukan tanggal']) {  // tiga bentuk tanggal bermasalah
    const r = rankJobC1({ ...baseNoDates, posted_at }, p104Ctx)  // nilai
    assert.equal(r.breakdown.freshness, null, String(posted_at))  // harapan: kesegaran null
    assert.equal(r.breakdown.workType, null)  // harapan: tipe kerja null
    assert.equal(r.breakdown.salary, null)  // harapan: gaji null
    // Hanya fit yang punya data: bobot efektif 1.00 dan skor sama dengan fit (lokasi cocok, tanpa penalti).
    assert.equal(r.breakdown.weights, '1.00/0.00/0.00/0.00')  // harapan: bobot efektif hanya fit
    assert.equal(r.score, r.breakdown.fit)  // harapan: skor sama dengan fit
    assert.ok(r.reasons.some((s) => /tanggal terbit belum tercantum/i.test(s)))  // harapan: alasan menyebut tanggal belum tercantum
  }
})

// Perilaku: work_type kosong membuat komponen tipe kerja null, dengan atau tanpa preferensi.
test('P1-04: work_type kosong membuat breakdown.workType null, baik dengan maupun tanpa preferensi tipe kerja', () => {
  const dated = { ...baseNoDates, posted_at: hoursAgo(3) }  // lowongan bertanggal
  const noPref = rankJobC1(dated, p104Ctx)  // tanpa preferensi
  assert.equal(noPref.breakdown.workType, null)  // harapan: tipe kerja null
  assert.equal(noPref.breakdown.weights, '0.82/0.18/0.00/0.00')  // harapan: bobot 0.82/0.18/0.00/0.00

  const withPref = rankJobC1(dated, { ...p104Ctx, workTypes: ['remote'] })  // dengan preferensi remote
  assert.equal(withPref.breakdown.workType, null)  // harapan: tetap null
  assert.equal(withPref.breakdown.weights, '0.82/0.18/0.00/0.00')  // harapan: bobot sama
  assert.equal(withPref.score, noPref.score)  // harapan: skor sama
})

// Perilaku: work_type terisi tetap dinilai (cocok 100, tidak cocok 15, remote tanpa preferensi 85, on-site 55).
test('P1-04: work_type terisi tetap dinilai (cocok 100, tidak cocok 15, remote tanpa preferensi 85, on-site 55)', () => {
  const dated = { ...baseNoDates, posted_at: hoursAgo(3) }  // lowongan bertanggal
  assert.equal(rankJobC1({ ...dated, work_type: 'remote' }, { ...p104Ctx, workTypes: ['remote'] }).breakdown.workType, 100)  // remote sesuai preferensi remote: 100
  assert.equal(rankJobC1({ ...dated, work_type: 'on-site' }, { ...p104Ctx, workTypes: ['remote'] }).breakdown.workType, 15)  // on-site vs preferensi remote: 15
  assert.equal(rankJobC1({ ...dated, work_type: 'remote' }, p104Ctx).breakdown.workType, 85)  // remote tanpa preferensi: 85
  assert.equal(rankJobC1({ ...dated, work_type: 'on-site' }, p104Ctx).breakdown.workType, 55)  // on-site tanpa preferensi: 55
})

// Perilaku: lowongan tanpa tanggal tidak dihukum angka sintetis 30 dan tidak melampaui lowongan baru yang sama persis.
test('P1-04: lowongan tanpa tanggal tidak lagi dihukum angka sintetis 30 dan tidak melampaui lowongan baru yang sama persis', () => {
  const undated = rankJobC1(baseNoDates, p104Ctx)  // tanpa tanggal
  const fresh = rankJobC1({ ...baseNoDates, posted_at: hoursAgo(3) }, p104Ctx)  // baru 3 jam
  const stale = rankJobC1({ ...baseNoDates, posted_at: daysAgo(60) }, p104Ctx)  // lama 60 hari
  assert.ok(typeof undated.score === 'number' && typeof fresh.score === 'number' && typeof stale.score === 'number')  // semua skor angka
  assert.ok(fresh.score >= undated.score, `${fresh.score} < ${undated.score}`)  // harapan: baru minimal setara tanpa tanggal
  assert.ok(undated.score > stale.score, `${undated.score} <= ${stale.score}`)  // harapan: tanpa tanggal lebih baik daripada lama
})
