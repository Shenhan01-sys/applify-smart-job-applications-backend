// Tes integrasi untuk pencarian lowongan di services/automation.service.ts (searchJobs, deriveKeywordsFromProfile, cleanDerivedTitle): skor kecocokan jobs.match_score, kata kunci turunan dari profil, dan penolakan pencarian kosong.
// Portal lowongan dipalsukan dengan kelas ScoreBoard (turunan BaseMCPClient) yang didaftarkan ke mcpRegistry, jadi tidak ada panggilan ke situs asli. Padanan Laravel: Http::fake untuk API lowongan.
// Jalankan: npx tsx --test tests/automation-match-score.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { FakeDb } from './helpers/fakeDb.ts'  // Impor FakeDb dari ./helpers/fakeDb.ts
import { AutomationService, cleanDerivedTitle, deriveKeywordsFromProfile, KEYWORDS_REQUIRED_MESSAGE, SearchInputError } from '../services/automation.service.ts'  // Impor AutomationService, cleanDerivedTitle, deriveKeywordsFromP... dari ../services/automation.service.ts
import { mcpRegistry } from '../services/mcp-registry.ts'  // Impor mcpRegistry dari ../services/mcp-registry.ts
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'  // Impor BaseMCPClient, type JobPosting, type MCPResponse dari ../mcp/shared/types.ts

/**
 * AutomationService.searchJobs dengan database dan sumber lowongan tiruan (tanpa jaringan): skill profil dibaca
 * di tempat yang sama dengan penyimpanan, dan kolom jobs.match_score terisi dengan skor relevansi 0-100.
 */

// Pembuat data lowongan palsu
const posting = (id: string, title: string, description: string): JobPosting => ({
  // ID lowongan
  id,
  // Judul
  title,
  // Deskripsi
  description,
  // Perusahaan uji
  company: 'PT Uji',
  // Lokasi uji
  location: 'Jakarta, Indonesia',
  // URL unik per lowongan
  url: `https://example.test/ms/${id}`,
})

// Klien portal palsu: kelas turunan BaseMCPClient yang mengembalikan tiga lowongan tetap
class ScoreBoard extends BaseMCPClient {
  // Nama portal
  name = 'scoreboard'
  // Alamat dasar palsu
  baseUrl = 'https://score.board'
  // Nama tampilan
  displayName = 'Score Board'
  // Jenis board
  kind = 'board' as const
  // Pencarian palsu
  async searchJobs(): Promise<MCPResponse> {
    // Balasan sukses
    return {
      success: true,
      data: {
        // Tiga lowongan
        jobs: [
          // Analis data dengan SQL dan Python
          posting('p1', 'Data Analyst', 'Kuasai SQL dan Python untuk dashboard'),
          // Analis data tanpa kata kunci skill
          posting('p2', 'Data Analyst', 'Laporan bulanan'),
          // Akuntan, tidak relevan
          posting('p3', 'Akuntan', 'Pembukuan'),
        ],
      },
    }
  }
  // Detail lowongan tidak dipakai
  async getJobDetails(): Promise<MCPResponse> {
    // Balasan gagal
    return { success: false, error: 'n/a' }
  }
}
// Daftarkan portal palsu ke registry
mcpRegistry.register('scoreboard', new ScoreBoard())

// Pembantu: panggil searchJobs untuk portal palsu
const search = (db: FakeDb, over: Record<string, any> = {}) =>
  // Panggil AutomationService.searchJobs
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['scoreboard'], location: 'any', ...over })

// Tes: skill profil dibaca dan jobs.match_score tersimpan sebagai bilangan bulat 0-100
test('searchJobs: skill profil dibaca dan jobs.match_score tersimpan (bulat 0-100)', async () => {
  // Kata kunci dari Pengaturan Otomasi (mode relevance): portal tidak menyaring lowongan yang tidak cocok. Kata kunci ketikan
  // (mode title) kini menyaring portal juga (UAT-022), lihat mcp/__tests__/search-relevance-g6.test.ts.
  const db = new FakeDb({
    // Pengaturan dengan kata kunci
    user_automation_settings: [{ user_id: 'u1', search_keywords: ['data analyst'] }],
    // Skill pengguna
    user_skills: [
      { user_id: 'u1', name: 'SQL' },
      { user_id: 'u1', name: 'Python' },
      { user_id: 'u2', name: 'Akuntansi' }, // milik pengguna lain: tidak dipakai
    ],
  })
  // Jalankan pencarian
  const res = await search(db)
  assert.equal(res.ingest?.inserted, 3)  // Cek: res.ingest?.inserted sama dengan 3
  // Peta id lowongan ke skor
  const stored = Object.fromEntries(db.rows('jobs').map((r) => [r.external_url.split('/').pop(), r.match_score]))
  // p1: 2 token di judul (6) + SQL (2) + Python (2) = 10 dari 10 -> 100
  assert.equal(stored.p1, 100)
  // p2: 6 dari 10 -> 60 (kedua skill tidak disebut)
  assert.equal(stored.p2, 60)
  // p3 lolos karena mode relevance tidak menyaring portal yang menjawab kueri utuh; tidak ada yang cocok -> 0, bukan null
  assert.equal(stored.p3, 0)
  // Semua skor bulat dan di rentang 0 sampai 100
  assert.ok(db.rows('jobs').every((r) => Number.isInteger(r.match_score) && r.match_score >= 0 && r.match_score <= 100))
  // skor per pengguna juga ada di respons
  assert.deepEqual(res.jobs.map((j) => j.match_score as number).sort((a, b) => a - b), [0, 60, 100])
})

// Tes: tanpa kata kunci, pengaturan, profil, dan skill pencarian ditolak 400 dengan pesan Indonesia
test('searchJobs: tanpa kata kunci, tanpa pengaturan, tanpa profil dan skill: ditolak 400 dengan pesan Indonesia, tidak mencari', async () => {
  const db = new FakeDb({})  // Siapkan database palsu di memori
  // Harus ditolak dengan SearchInputError
  await assert.rejects(search(db), (err: any) => {
    assert.ok(err instanceof SearchInputError)  // Cek: err instanceof SearchInputError bernilai benar
    assert.equal(err.statusCode, 400)  // Cek: err.statusCode sama dengan 400
    assert.equal(err.code, 'keywords_required')  // Cek: err.code sama dengan 'keywords_required'
    assert.equal(err.message, KEYWORDS_REQUIRED_MESSAGE)  // Cek: err.message sama dengan KEYWORDS_REQUIRED_MESSAGE
    // Pesan memandu pengguna mengisi jabatan atau kata kunci
    assert.match(err.message, /Isi jabatan di profil atau kata kunci di Pengaturan Otomasi/)
    // Kembalikan true agar assert.rejects menerima galat ini
    return true
  })
  assert.equal(db.rows('jobs').length, 0)  // Cek: db.rows('jobs').length sama dengan 0
  // Kata kunci kosong atau spasi saja dari klien sama dengan tidak ada.
  await assert.rejects(search(db, { keywords: '   ' }), SearchInputError)
})

// Tes: pengguna baru tanpa kata kunci memakai jabatan profil ditambah tiga skill teratas
test('searchJobs: pengguna baru tanpa kata kunci memakai jabatan profil + tiga skill teratas', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    // Dua profil, hanya u1 yang dipakai
    profiles: [{ id: 'u1', current_title: 'Data Analyst' }, { id: 'u2', current_title: 'Akuntan' }],
    // Skill berbagai tingkat kemahiran
    user_skills: [
      { user_id: 'u1', name: 'Excel', proficiency_level: 2 },
      { user_id: 'u1', name: 'SQL', proficiency_level: 5 },
      { user_id: 'u1', name: 'Python', proficiency_level: 4 },
      { user_id: 'u1', name: 'Tableau', proficiency_level: 3 },
      { user_id: 'u2', name: 'Akuntansi', proficiency_level: 5 },
    ],
  })
  // Jalankan pencarian
  const res = await search(db)
  assert.equal(res.query.keywords, 'Data Analyst SQL Python Tableau')  // Cek: res.query.keywords sama dengan 'Data Analyst SQL Python Tableau'
  // Log scan mencatat dari mana kata kunci berasal
  const log = db.rows('application_logs').find((r) => r.action === 'scan')!
  assert.equal(log.details.keywords, 'Data Analyst SQL Python Tableau')  // Cek: log.details.keywords sama dengan 'Data Analyst SQL Python Tableau'
  assert.equal(log.details.keywords_source, 'profile')  // Cek: log.details.keywords_source sama dengan 'profile'
})

// Tes: tanpa jabatan profil, jabatan pengalaman kerja terbaru dipakai; tanpa keduanya cukup skill; kosong semua ditolak
test('searchJobs: tanpa jabatan, jabatan pengalaman kerja terbaru dipakai; tanpa keduanya cukup skill; keduanya kosong ditolak', async () => {
  // `profiles` tidak punya kolom `headline` (bug sampai 1 Des 2026: memilihnya membuat kueri profil gagal).
  const roleOnly = new FakeDb({
    // Profil tanpa jabatan
    profiles: [{ id: 'u1', current_title: '' }],
    // Riwayat kerja
    work_experiences: [
      { user_id: 'u1', role_title: 'Admin Gudang', is_current: false, start_date: '2023-01-01' },
      { user_id: 'u1', role_title: 'Product Designer (Kontrak) — Studio X', is_current: true, start_date: '2022-01-01' },
    ],
  })
  assert.equal((await search(roleOnly)).query.keywords, 'Product Designer', 'pengalaman yang masih berjalan didahulukan')  // Cek: (await search(roleOnly)).query.keywords sama dengan 'Product Designer' (pengalaman yang masih berjalan didahulukan)

  // Hanya skill
  const skillsOnly = new FakeDb({ profiles: [{ id: 'u1', current_title: null }], user_skills: [{ user_id: 'u1', name: 'Figma' }] })
  assert.equal((await search(skillsOnly)).query.keywords, 'Figma')  // Cek: (await search(skillsOnly)).query.keywords sama dengan 'Figma'

  // Semua kosong ditolak
  await assert.rejects(search(new FakeDb({ profiles: [{ id: 'u1', current_title: null }] })), SearchInputError)
})

// Tes: kueri profil hanya memilih kolom yang ada (tanpa headline); tes ini membaca source sebagai teks
test('searchJobs: kueri profil hanya memilih kolom yang ada (tanpa headline)', async () => {
  // Impor fs secara dinamis
  const { readFileSync } = await import('node:fs')
  // Baca isi file service sebagai teks
  const src = readFileSync(new URL('../services/automation.service.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /from\('profiles'\)\.select\('[^']*headline/)  // Cek: src tidak cocok dengan pola /from\('profiles'\)\.select\('[^']*headline/
})

// Tes: cleanDerivedTitle membuang keterangan sesudah tanda pisah, kurung, atau koma; judul terlalu panjang menjadi kosong
test('cleanDerivedTitle: keterangan sesudah tanda pisah, kurung, atau koma dibuang; terlalu panjang kosong', () => {
  // Contoh judul dengan keterangan
  assert.equal(cleanDerivedTitle('Fullstack Developer (Magang) — ERP Pantau Dapur (program MBG)'), 'Fullstack Developer')
  assert.equal(cleanDerivedTitle('Web 3 Developer'), 'Web 3 Developer')  // Cek: cleanDerivedTitle('Web 3 Developer') sama dengan 'Web 3 Developer'
  assert.equal(cleanDerivedTitle('Data Analyst - PT Contoh'), 'Data Analyst')  // Cek: cleanDerivedTitle('Data Analyst - PT Contoh') sama dengan 'Data Analyst'
  // Contoh judul dengan koma
  assert.equal(cleanDerivedTitle('Asisten Peneliti & VR Developer, Immersive VR'), 'Asisten Peneliti & VR Developer')
  assert.equal(cleanDerivedTitle('x'.repeat(61)), '')  // Cek: cleanDerivedTitle('x'.repeat(61)) sama dengan ''
  assert.equal(cleanDerivedTitle(null), '')  // Cek: cleanDerivedTitle(null) sama dengan ''
})

// Tes: skill bahasa (Indonesian, English, dan sejenisnya) tidak dipakai sebagai kata kunci
test('deriveKeywordsFromProfile: skill bahasa tidak dipakai (log production: "Indonesian Privy Wallet Web3")', () => {
  // Daftar skill campuran bahasa dan teknologi
  const skills = [
    { name: 'Indonesian', proficiency_level: 5 },
    { name: 'English', proficiency_level: 5 },
    { name: 'Bahasa Mandarin', proficiency_level: 4 },
    { name: 'Web3', proficiency_level: 4 },
    { name: 'Privy Wallet', proficiency_level: 3 },
    { name: 'LLM pipelines', proficiency_level: 3 },
  ]
  // Seri tingkat 3: "LLM pipelines" (teknologi yang dikenal) mendahului "Privy Wallet"; himpunan skill-nya sama dengan log production.
  assert.equal(deriveKeywordsFromProfile({ current_title: 'Web 3 Developer' }, skills), 'Web 3 Developer Web3 LLM pipelines Privy Wallet')
})

// Tes: kata kunci dari permintaan atau Pengaturan Otomasi menang atas profil
test('searchJobs: kata kunci permintaan atau Pengaturan Otomasi menang atas profil', async () => {
  // Profil Akuntan
  const profile = { profiles: [{ id: 'u1', current_title: 'Akuntan' }] }
  // Kata kunci dari pengaturan
  const fromSettings = new FakeDb({ ...profile, user_automation_settings: [{ user_id: 'u1', search_keywords: ['data', 'analyst'] }] })
  // Jalankan pencarian
  const a = await search(fromSettings)
  assert.equal(a.query.keywords, 'data analyst')  // Cek: a.query.keywords sama dengan 'data analyst'
  // Sumber kata kunci dicatat di log
  assert.equal(fromSettings.rows('application_logs').find((r) => r.action === 'scan')!.details.keywords_source, 'settings')

  // Kata kunci dari permintaan
  const request = new FakeDb({ ...profile, user_automation_settings: [{ user_id: 'u1', search_keywords: ['data'] }] })
  // Jalankan pencarian
  const b = await search(request, { keywords: 'backend engineer' })
  assert.equal(b.query.keywords, 'backend engineer')  // Cek: b.query.keywords sama dengan 'backend engineer'
  // Sumber kata kunci dari permintaan
  assert.equal(request.rows('application_logs').find((r) => r.action === 'scan')!.details.keywords_source, 'request')
})

// Tes: deriveKeywordsFromProfile tanpa duplikat, urut kemahiran, paling banyak tiga skill
test('deriveKeywordsFromProfile: tanpa duplikat, urut kemahiran, paling banyak tiga skill', () => {
  // Cek hasil derivasi
  assert.equal(
    // Jabatan dengan spasi ganda
    deriveKeywordsFromProfile({ current_title: 'Data  Analyst' }, [
      { name: 'data analyst', proficiency_level: 9 },
      { name: 'SQL', proficiency_level: 1 },
      { name: 'R', proficiency_level: 3 },
      { name: 'Go', proficiency_level: 2 },
      { name: 'Rust', proficiency_level: 0 },
    ]),
    // Hasil yang diharapkan
    'Data Analyst R Go'
  )
  assert.equal(deriveKeywordsFromProfile(null, []), '')  // Cek: deriveKeywordsFromProfile(null, []) sama dengan ''
  assert.equal(deriveKeywordsFromProfile(undefined, null), '')  // Cek: deriveKeywordsFromProfile(undefined, null) sama dengan ''
})

// Tes: lowongan lama tanpa skor diisi; yang sudah punya skor tidak ditimpa
test('searchJobs: lowongan lama tanpa skor diisi, lowongan yang sudah punya skor tidak ditimpa', async () => {
  const db = new FakeDb({  // Siapkan database palsu di memori
    // Skill pengguna
    user_skills: [{ user_id: 'u1', name: 'SQL' }],
    // Lowongan lama
    jobs: [
      // Tanpa skor
      { id: 'old1', external_url: 'https://example.test/ms/p1', match_score: null },
      // Sudah punya skor 77
      { id: 'old2', external_url: 'https://example.test/ms/p2', match_score: 77 },
    ],
  })
  // Jalankan pencarian
  const res = await search(db, { keywords: 'data analyst' })
  assert.equal(res.ingest?.duplicates, 2)  // Cek: res.ingest?.duplicates sama dengan 2
  assert.equal(res.ingest?.backfilled, 1)  // Cek: res.ingest?.backfilled sama dengan 1
  assert.equal(db.rows('jobs').find((r) => r.id === 'old1')!.match_score, 100)  // Cek: db.rows('jobs').find((r) => r.id === 'old1')!.match_score sama dengan 100
  assert.equal(db.rows('jobs').find((r) => r.id === 'old2')!.match_score, 77)  // Cek: db.rows('jobs').find((r) => r.id === 'old2')!.match_score sama dengan 77
})

// Tes: persist=false tidak menulis ke tabel jobs
test('searchJobs: persist=false tidak menulis ke tabel jobs', async () => {
  const db = new FakeDb({ user_skills: [{ user_id: 'u1', name: 'SQL' }] })  // Siapkan database palsu di memori
  // Jalankan pencarian tanpa menyimpan
  const res = await search(db, { keywords: 'data analyst', persist: false })
  assert.equal(res.ingest, null)  // Cek: res.ingest sama dengan null
  assert.equal(db.rows('jobs').length, 0)  // Cek: db.rows('jobs').length sama dengan 0
  assert.ok(res.jobs.every((j) => typeof j.match_score === 'number'))  // Cek: res.jobs.every((j) => typeof j.match_score === 'number') bernilai benar
})
