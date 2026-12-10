// FILE TES: mcp/__tests__/aggregation.test.ts. Menguji services/job-aggregation.service.ts (aggregateJobs) dan mcp-registry.
// Jenis: tes unit/integrasi tanpa jaringan. Dua "sumber lowongan" palsu didaftarkan ke registry, lalu hasil agregasinya diperiksa.
// Cara menjalankan: `npx tsx --test mcp/__tests__/aggregation.test.ts` (satu file), atau seluruh tes backend lewat perintah di SOP bagian 4.
// Padanan Laravel: kelas PHPUnit/Pest di tests/Feature, dengan `Http::fake()` mengganti HTTP asli dan `assertEquals` menjadi `assert.equal`.
// Konsep dasar yang dipakai di seluruh folder tes:
// - node:test = pelari tes bawaan Node. `test(nama, fungsi)` mendaftarkan satu kasus uji; kasus gagal bila fungsinya melempar error.
// - assert/strict = pustaka cek bawaan Node. `assert.equal(a, b)` memakai === (ketat), `assert.deepEqual` membandingkan isi objek/array,
//   `assert.ok(x)` lolos bila x truthy, `assert.match(teks, regex)` lolos bila teks cocok regex. Padanannya PHPUnit: assertSame, assertEquals, assertTrue, assertMatchesRegularExpression.
// - Fake/stub = kelas tiruan yang menjawab data tetap. Dipakai supaya tes cepat, deterministik, dan tidak memukul portal lowongan sungguhan.
import { test } from 'node:test'  // test = pendaftar satu kasus uji (mirip `it()` di Pest atau method `test_xxx` di PHPUnit)
import assert from 'node:assert/strict'  // assert strict: semua perbandingan memakai === (tanpa konversi tipe diam-diam)
import { BaseMCPClient, MCPResponse, SearchParams, JobPosting } from '../shared/types.js'  // BaseMCPClient = kelas dasar klien portal; MCPResponse/SearchParams/JobPosting = tipe bentuk data (hanya tipe, hilang saat dijalankan)
import { mcpRegistry } from '../../services/mcp-registry.js'  // mcpRegistry = daftar semua sumber lowongan (Greenhouse, Lever, dst.); tes menambah dua sumber palsu ke daftar ini
import { aggregateJobs } from '../../services/job-aggregation.service.js'  // aggregateJobs = fungsi yang diuji: memanggil tiap sumber, menyaring, membuang duplikat, lalu mengurutkan

// Blok komentar di bawah menjelaskan tujuan file ini (komentar asli penulis, dipertahankan).
/**
 * Uji alur agregasi TANPA jaringan: dua sumber palsu didaftarkan ke registry lalu
 * aggregateJobs() diperiksa untuk filter lokasi, filter kata kunci ATS, deduplikasi
 * lintas sumber, pemeringkatan, batas per sumber, dan pencatatan error per papan.
 */

// Pabrik data (seperti Factory di Laravel): membuat satu lowongan dengan nilai bawaan, lalu `...p` menimpa dengan nilai dari pemanggil.
const job = (p: Partial<JobPosting> & { id: string; title: string }): JobPosting => ({
  company: 'PT Uji',  // perusahaan bawaan
  location: 'Jakarta, Indonesia',  // lokasi bawaan: dalam Indonesia, supaya lolos filter lokasi "Indonesia"
  description: '',  // deskripsi bawaan kosong
  url: `https://example.test/${p.id}`,  // URL unik per id supaya tidak dianggap duplikat kecuali sengaja disamakan
  ...p,  // nilai dari pemanggil (id, judul, dst.) menimpa bawaan di atas
})

// Sumber palsu bertipe "board" (portal lowongan terbuka). Dipakai sebagai pengganti klien portal asli.
class FakeBoard extends BaseMCPClient {
  name = 'fakeboard'  // nama kunci di registry
  baseUrl = 'https://fake.board'  // alamat palsu; tidak pernah dipanggil karena searchJobs di bawah dioverride
  displayName = 'Fake Board'  // nama tampilan di UI
  kind = 'board' as const  // kind 'board' = portal biasa; filter kata kunci memakai aturan portal
  // searchJobs palsu: selalu mengembalikan 4 lowongan tetap tanpa jaringan.
  async searchJobs(): Promise<MCPResponse> {
    return {  // mengembalikan bentuk MCPResponse sukses
      success: true,
      data: {  // data berisi daftar lowongan
        jobs: [  // daftar 4 lowongan untuk diuji
          job({ id: 'b1', title: 'Data Analyst', description: 'SQL dan Python', posted_at: '2026-09-01' }),  // lowongan sah (Jakarta, judul cocok, ada tanggal terbit)
          job({ id: 'b2', title: 'Data Analyst Intern', location: 'Singapore' }), // dibuang: lokasi
          job({ id: 'b3', title: 'Business Intelligence', description: 'dashboard data analyst', posted_at: 'bukan-tanggal' }),  // kata kunci hanya di deskripsi, tanggal rusak: harus dibuang filter judul dan tanggalnya diabaikan
          job({ id: 'dup', title: 'Senior Data Analyst', url: 'https://example.test/SAME' }),  // URL 'SAME' disamakan dengan lowongan sumber lain untuk menguji deduplikasi lintas sumber
        ],
      },
    }
  }
  // getJobDetails wajib ada karena kelas dasar abstrak; tidak dipakai di tes ini sehingga selalu gagal.
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }  // jawaban gagal sederhana
  }
}

// Sumber palsu bertipe ATS (sistem pelamar per perusahaan). ATS wajib menyebut perusahaan, jadi ada `requiresCompany`.
class FakeAts extends BaseMCPClient {
  name = 'fakeats'  // kunci registry
  baseUrl = 'https://fake.ats'  // alamat palsu
  displayName = 'Fake ATS'  // nama tampilan
  kind = 'ats' as const  // kind 'ats' = papan per perusahaan; filter kata kunci ATS memakai judul
  requiresCompany = true  // sumber ini baru dipanggil bila perusahaan (papan) disebutkan
  // searchJobs palsu ATS: papan bernama 'rusak' meniru galat 404, selain itu mengembalikan tiga lowongan.
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    if (p.company === 'rusak') return { success: false, error: 'HTTP 404: papan tidak ada' }  // papan 'rusak': mengembalikan gagal supaya tes bisa memeriksa pencatatan error per papan
    return {  // selain itu sukses
      success: true,
      data: {  // data sukses
        jobs: [  // tiga lowongan palsu
          job({ id: 'a1', title: 'Data Analyst', description: 'SQL Tableau', company: p.company! }),  // lowongan sah: judul dan skill cocok; nama perusahaan diisi dari parameter papan
          job({ id: 'a2', title: 'Frontend Developer', company: p.company! }), // dibuang: kata kunci (ATS)
          job({ id: 'a3', title: 'Data Analyst', url: 'https://example.test/SAME', company: p.company! }), // duplikat URL
        ],
      },
    }
  }
  // getJobDetails ATS tidak dipakai; selalu gagal.
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }  // jawaban gagal sederhana
  }
}

// Mendaftarkan kedua sumber palsu ke registry global sebelum tes jalan (efek ini tetap sampai proses tes selesai).
mcpRegistry.register('fakeboard', new FakeBoard())  // sumber palsu board
mcpRegistry.register('fakeats', new FakeAts())  // sumber palsu ATS

// TES 1: alur penuh aggregateJobs. Menjamin filter lokasi, filter kata kunci ATS, dedupe URL, peringkat, dan error per papan bekerja bersama.
// Bug yang dicegah: lowongan di luar lokasi atau tidak relevan ikut tampil, atau lowongan yang sama muncul dua kali dari sumber berbeda.
test('aggregateJobs: filter lokasi & kata kunci, dedupe, ranking, error per papan', async () => {
  const r = await aggregateJobs({  // jalankan agregasi (semua sumber di bawah dipalsukan)
    keywords: 'data analyst',  // kata kunci pencarian
    location: 'Indonesia',  // lokasi target Indonesia
    platforms: ['fakeboard', 'fakeats', 'tidak-ada'],  // tiga nama sumber; 'tidak-ada' sengaja tidak dikenal
    companies: { fakeats: ['acme', 'rusak'] },  // papan ATS yang dipindai: 'acme' normal, 'rusak' selalu 404
    skills: ['SQL'],  // skill pengguna untuk menghitung kecocokan
  })

  // sumber tak dikenal diabaikan, urutan stats mengikuti permintaan
  assert.deepEqual(r.query.platforms, ['fakeboard', 'fakeats'])  // sumber tak dikenal ('tidak-ada') hilang dari daftar platform yang dijalankan
  assert.deepEqual(r.stats.map((s) => s.platform), ['fakeboard', 'fakeats'])  // urutan statistik per sumber mengikuti urutan permintaan

  const board = r.stats.find((s) => s.platform === 'fakeboard')!  // ambil statistik sumber board (tanda ! = yakin tidak undefined)
  assert.equal(board.fetched, 4)  // board mengembalikan 4 lowongan mentah
  // Singapore dibuang (lokasi). "Business Intelligence" (kata kunci hanya di deskripsi) dibuang juga: portal kini disaring di
  // judul seperti ATS (UAT-022; uji langsung "QA intern" di Kalibrr membawa lowongan yang deskripsinya sekadar menyebut QA).
  assert.equal(board.afterFilter, 2)  // setelah filter lokasi dan judul tinggal 2 (Singapore dan "Business Intelligence" dibuang)

  const ats = r.stats.find((s) => s.platform === 'fakeats')!  // ambil statistik sumber ATS
  assert.deepEqual(ats.boards, ['acme', 'rusak'])  // papan yang dipindai tercatat sesuai input
  assert.equal(ats.fetched, 3)  // dua papan x tiga lowongan, papan 'rusak' gagal, jadi hanya papan acme: tiga lowongan mentah
  assert.equal(ats.afterFilter, 2) // Frontend dibuang oleh filter kata kunci ATS
  assert.equal(ats.errors.length, 1)  // tepat satu error (papan 'rusak') tercatat tanpa menggagalkan seluruh pencarian
  assert.match(ats.errors[0], /404/)  // pesan error memuat 404 dari papan rusak

  // 2 (board) + 2 (ats) - 1 duplikat URL = 3
  assert.equal(r.total, 3)  // total akhir 3 setelah satu URL kembar dibuang
  assert.equal(new Set(r.jobs.map((j) => j.url.toLowerCase())).size, 3)  // jumlah URL unik (huruf kecil) juga 3: bukti tidak ada duplikat

  // terurut menurun menurut relevansi; lowongan berjudul "Data Analyst" + SQL di atas
  for (let i = 1; i < r.jobs.length; i++) assert.ok(r.jobs[i - 1].relevance >= r.jobs[i].relevance)  // pengecekan berurutan: tiap lowongan relevansinya tidak lebih kecil dari lowongan sesudahnya (urut menurun)
  assert.equal(r.jobs[0].title, 'Data Analyst')  // peringkat teratas adalah "Data Analyst"
  assert.deepEqual(r.jobs[0].matchedSkills, ['sql'])  // skill SQL yang cocok tercatat huruf kecil
  assert.ok(r.jobs.every((j) => j.relevance >= 0 && j.relevance <= 100))  // skor relevansi selalu di rentang 0 sampai 100
  // match_score (kolom jobs.match_score) = relevansi yang sama, bulat 0-100, karena ada kata kunci dan skill
  assert.ok(r.jobs.every((j) => j.match_score === j.relevance && Number.isInteger(j.match_score)))  // match_score (kolom di tabel jobs) sama dengan relevansi dan bilangan bulat
})

// TES 2: match_score = null bila tidak ada dasar penilaian (tanpa kata kunci dan tanpa skill); bila ada skill, tetap dihitung.
// Bug yang dicegah: skor 0 palsu ditampilkan padahal sebenarnya tidak ada yang dinilai.
test('aggregateJobs: match_score null bila tidak ada kata kunci dan tidak ada skill; dari skill saja tetap dihitung', async () => {
  const none = await aggregateJobs({ keywords: '', location: 'any', platforms: ['fakeboard'] })  // tanpa kata kunci dan tanpa skill
  assert.ok(none.jobs.length > 0)  // ada hasil (hanya lokasi 'any' yang menyaring)
  assert.ok(none.jobs.every((j) => j.match_score === null))  // semua skor null (bukan 0): tidak ada dasar penilaian

  const skillsOnly = await aggregateJobs({ keywords: '', location: 'any', platforms: ['fakeboard'], skills: ['SQL'] })  // hanya skill SQL, tanpa kata kunci
  const analyst = skillsOnly.jobs.find((j) => j.title === 'Data Analyst')!  // cari lowongan "Data Analyst" (deskripsinya menyebut SQL)
  assert.equal(analyst.match_score, 100) // satu-satunya skill (SQL) ada di deskripsi
  const intern = skillsOnly.jobs.find((j) => j.title === 'Data Analyst Intern')!  // cari lowongan "Data Analyst Intern" (tanpa deskripsi)
  assert.equal(intern.match_score, 0) // ada dasar penilaian tetapi tidak ada yang cocok: 0, bukan null
})

// TES 3: limitPerSource memotong hasil per sumber; lokasi "any" berarti tanpa filter lokasi.
test('aggregateJobs: batas per sumber & lokasi "any"', async () => {
  const r = await aggregateJobs({ keywords: 'data analyst', location: 'any', platforms: ['fakeboard'], limitPerSource: 2 })  // ambil dari 'fakeboard' dengan batas 2 hasil
  assert.equal(r.query.location, 'any')  // lokasi 'any' tetap tercatat apa adanya di query
  assert.equal(r.stats[0].fetched, 4)  // empat lowongan mentah dari sumber
  assert.equal(r.stats[0].afterFilter, 2) // Singapore ikut (tanpa filter lokasi) tapi dipotong ke 2 teratas
  assert.equal(r.total, 2)  // total akhir 2
})

// TES 4: registry berisi sumber bawaan dan papan ATS diambil dari config (config/job-boards.json).
test('registry: sumber default non-browser & papan ATS dari config', () => {
  const d = mcpRegistry.describe()  // describe() = ringkasan semua sumber terdaftar
  const names = d.map((s) => s.name)  // ambil hanya nama sumber
  for (const p of ['greenhouse', 'lever', 'ashby', 'workable', 'smartrecruiters', 'breezy', 'jobstreet', 'glints', 'kalibrr', 'linkedin']) {  // sepuluh sumber wajib ada
    assert.ok(names.includes(p), `sumber ${p} terdaftar`)  // gagal dengan pesan jelas bila salah satu sumber hilang dari registry
  }
  assert.equal(d.find((s) => s.name === 'linkedin')!.kind, 'browser')  // LinkedIn bertipe browser (butuh ekstensi)
  assert.equal(d.find((s) => s.name === 'kalibrr')!.kind, 'board')  // Kalibrr bertipe board
  assert.equal(d.find((s) => s.name === 'smartrecruiters')!.requiresCompany, true)  // SmartRecruiters mewajibkan nama perusahaan
  assert.ok(mcpRegistry.boardsFor('smartrecruiters').length > 0)  // ada setidaknya satu papan SmartRecruiters di config
})

// Sumber palsu berhalaman: mencatat nomor halaman yang diminta di `seen`, berhenti memberi data setelah halaman 3.
class PagedBoard extends BaseMCPClient {
  name = 'pagedboard'  // kunci registry
  baseUrl = 'https://paged.board'  // alamat palsu
  displayName = 'Paged Board'  // nama tampilan
  kind = 'board' as const  // portal biasa
  seen: number[] = []  // daftar halaman yang pernah diminta
  // searchJobs palsu berhalaman: dua lowongan per halaman, kosong setelah halaman 3.
  async searchJobs(p: SearchParams): Promise<MCPResponse> {
    const page = p.page ?? 1  // halaman default 1 bila tidak diminta
    this.seen.push(page)  // catat halaman yang diminta
    if (page > 3) return { success: true, data: { jobs: [] } }  // lewat halaman 3: kosong (sinyal berhenti)
    return { success: true, data: { jobs: [job({ id: `p${page}a`, title: 'Staff' }), job({ id: `p${page}b`, title: 'Admin' })] } }  // dua lowongan per halaman dengan id unik
  }
  async getJobDetails(): Promise<MCPResponse> {
    return { success: false, error: 'n/a' }
  }
}

// TES 5: parameter pages mengambil beberapa halaman dan berhenti begitu ada halaman kosong.
// Bug yang dicegah: pencarian berulang tanpa henti ke portal atau hanya halaman pertama padahal pengguna minta banyak halaman.
test('aggregateJobs: pages mengambil beberapa halaman dan berhenti di halaman kosong', async () => {
  const board = new PagedBoard()  // buat sumber berhalaman
  mcpRegistry.register('pagedboard', board)  // daftarkan ke registry
  const one = await aggregateJobs({ keywords: '', location: 'any', platforms: ['pagedboard'] })  // tanpa parameter pages
  assert.deepEqual(board.seen, [1]) // default: satu halaman
  assert.equal(one.total, 2)  // dua lowongan dari satu halaman

  board.seen = []  // kosongkan catatan halaman
  const many = await aggregateJobs({ keywords: '', location: 'any', platforms: ['pagedboard'], pages: 99 })  // minta sampai 99 halaman
  assert.deepEqual(board.seen, [1, 2, 3, 4]) // halaman 4 kosong -> berhenti
  assert.equal(many.total, 6)  // 3 halaman x 2 = 6 lowongan
  assert.equal(many.stats[0].fetched, 6)  // statistik sumber juga mencatat 6 hasil mentah
})
