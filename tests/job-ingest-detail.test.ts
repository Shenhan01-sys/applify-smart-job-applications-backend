// Tes unit untuk services/job-ingest.service.ts: menyimpan lowongan hasil pencarian ke tabel `jobs`,
// termasuk gaji terstruktur, syarat, dan pelengkapan baris duplikat tanpa menimpa data yang sudah bagus.
// Jenis tes: unit dengan FakeDb (database tiruan di memori), tanpa jaringan.
// Jalankan: `npx tsx --test tests/job-ingest-detail.test.ts` dari folder backend.
// Padanan Laravel: `Job::upsert` atau `firstOrCreate` diuji dengan database SQLite in-memory; `FakeDb` setara itu.
import { test } from 'node:test'  // Runner tes bawaan Node
import assert from 'node:assert/strict'  // Assertion mode strict
import { FakeDb } from './helpers/fakeDb.ts'  // Database tiruan meniru query builder Supabase
import { detailPatch, ingestJobs, requirementsOf } from '../services/job-ingest.service.ts'  // Fungsi yang diuji: ingestJobs (simpan massal), detailPatch (hitung bidang yang perlu dilengkapi), requirementsOf (rapikan syarat)
import type { RankedJob } from '../services/job-aggregation.service.ts'  // Tipe lowongan hasil peringkat, hanya untuk typing fixture

/**
 * Penyimpanan gaji dan syarat dari hasil pencarian, dan pelengkapan baris lama (duplikat) tanpa menimpa data bagus.
 * FakeDb menggantikan Supabase; tidak ada jaringan.
 */

// Pembuat lowongan hasil pencarian contoh dengan nilai bawaan; `p` menimpa bidang tertentu.
const rj = (p: Partial<RankedJob> & { id: string }): RankedJob => ({
  title: 'Data Analyst',  // Judul bawaan
  company: 'PT Uji',  // Perusahaan bawaan
  location: 'Jakarta',
  description: 'teaser singkat',  // Deskripsi hanya teaser singkat
  url: `https://example.test/${p.id}`,  // URL unik per id supaya bisa dicek duplikat
  platform: 'jobstreet',  // Platform bawaan
  relevance: 50,  // Skor relevansi dan kecocokan 50
  match_score: 50,
  matchedKeywords: [],
  matchedSkills: [],
  ...p,  // Timpa dengan parameter tes
})

// Pembuat baris `jobs` yang sudah ada di database, dipakai untuk skenario duplikat.
const existing = (id: string, over: Record<string, any> = {}) => ({
  id: `row-${id}`, title: 'Data Analyst', company: 'PT Uji', external_url: `https://example.test/${id}`, status: 'active',  // URL sama dengan lowongan baru supaya terdeteksi duplikat
  match_score: 70, description: 'teaser singkat', requirements: [], salary_min: null, salary_max: null, ...over,  // Skor 70, deskripsi pendek, syarat dan gaji kosong
})

// Perilaku: insert menyimpan gaji terstruktur sebagai bilangan bulat dan skills sebagai larik syarat, bila syarat sumber tidak ada.
// Kenapa penting: kolom salary di Postgres bertipe integer; angka desimal atau terlalu besar akan membuat insert gagal.
test('insert: gaji terstruktur dan skills ikut tersimpan (bilangan bulat; requirements sebagai larik)', async () => {
  const db = new FakeDb({ jobs: [] })  // Tabel jobs kosong
  const s = await ingestJobs(db as any, [  // Simpan enam lowongan sekaligus
    rj({ id: 'a', salary_min: 9_000_000, salary_max: 13_000_000, salary_currency: 'IDR', salary_period: 'month', salary_range: 'Rp 9.000.000 - Rp 13.000.000 per month' }),  // Lowongan a: gaji terstruktur lengkap
    rj({ id: 'b', salary_range: 'Rp 6,5 jt', skills: ['Excel', 'SQL', 'Excel'] }), // hanya teks: diurai
    rj({ id: 'c', requirements: ['Minimal S1', 'Menguasai SQL'], skills: ['abaikan'] }),  // Lowongan c: syarat dari sumber, skills diabaikan
    rj({ id: 'd', salary_range: 'Gaji kompetitif' }),  // Lowongan d: teks gaji tak terbaca
    rj({ id: 'e', salary_min: 3e9, salary_max: 4.5e9, salary_currency: 'IDR', salary_period: 'year' }),  // Lowongan e: gaji miliaran, harus dijepit ke batas int32
    rj({ id: 'f', salary_min: 6_500_000.4, salary_max: 7_000_000.6, salary_currency: 'IDR', salary_period: 'month' }),  // Lowongan f: gaji desimal, harus dibulatkan
  ])
  assert.equal(s.inserted, 6)  // Keenamnya tersimpan
  const [a, b, c, d, e, f] = db.rows('jobs')  // Ambil enam baris hasilnya
  assert.deepEqual([a.salary_min, a.salary_max, a.salary_currency, a.salary_period], [9_000_000, 13_000_000, 'IDR', 'month'])  // Gaji terstruktur utuh
  assert.deepEqual([b.salary_min, b.salary_max, b.salary_period], [6_500_000, 6_500_000, 'month'])  // Teks "Rp 6,5 jt" diurai menjadi 6,5 juta
  assert.deepEqual(b.requirements, ['Excel', 'SQL'])  // Skills menjadi requirements tanpa duplikat
  assert.deepEqual(c.requirements, ['Minimal S1', 'Menguasai SQL'], 'requirements sumber didahulukan atas skills')  // Syarat sumber didahulukan atas skills
  assert.equal('salary_min' in d, false, 'gaji tak terbaca tidak ditulis sama sekali')  // Gaji tak terbaca tidak ditulis sama sekali
  assert.equal('requirements' in d, false)  // requirements juga tidak ditulis
  assert.equal(e.salary_min, 2147483647, 'terjepit ke int32')  // Nilai 3 miliar dijepit ke 2147483647 (batas integer 32-bit Postgres)
  assert.equal(e.salary_max, 2147483647)  // Nilai maksimum juga dijepit
  assert.deepEqual([f.salary_min, f.salary_max], [6_500_000, 7_000_001])  // Desimal dibulatkan: 6.500.000,4 menjadi 6.500.000 dan 7.000.000,6 menjadi 7.000.001
  for (const r of [a, b, e, f]) assert.ok(Number.isInteger(r.salary_min) && Number.isInteger(r.salary_max))  // Semua gaji yang tersimpan adalah bilangan bulat
})

// Perilaku: baris duplikat dilengkapi (gaji, syarat, deskripsi lebih panjang) dan hitungan `enriched` benar.
// Kenapa penting: lowongan yang sama muncul dari beberapa pencarian; yang terbaru bisa membawa detail lebih lengkap.
test('duplikat: gaji kosong, syarat kosong, dan deskripsi lebih pendek dilengkapi; summary.enriched dihitung', async () => {
  const db = new FakeDb({ jobs: [existing('a')] })  // Satu baris lama dengan data minim
  const s = await ingestJobs(db as any, [  // Simpan lowongan dengan id sama tapi data lebih lengkap
    rj({
      id: 'a', description: 'deskripsi yang jauh lebih panjang dari teaser lama',
      salary_min: 9_000_000, salary_max: 13_000_000, salary_currency: 'IDR', salary_period: 'month',
      skills: ['Excel', 'SQL'], match_score: 66,
    }),
  ])
  assert.equal(s.inserted, 0)  // Tidak ada insert baru
  assert.equal(s.duplicates, 1)  // Satu duplikat
  assert.equal(s.enriched, 1)  // Satu baris diperkaya
  assert.equal(db.rows('jobs').length, 1)  // Jumlah baris tetap satu
  const r = db.rows('jobs')[0]  // Ambil baris hasil
  assert.deepEqual([r.salary_min, r.salary_max, r.salary_currency, r.salary_period], [9_000_000, 13_000_000, 'IDR', 'month'])  // Gaji terisi
  assert.deepEqual(r.requirements, ['Excel', 'SQL'])  // Skills menjadi syarat
  assert.equal(r.description, 'deskripsi yang jauh lebih panjang dari teaser lama')  // Deskripsi diganti yang lebih panjang
  assert.equal(r.match_score, 70, 'skor lama tidak ditimpa')  // Skor lama 70 tidak ditimpa 66
  assert.ok(Date.parse(r.updated_at) > 0)  // updated_at terisi tanggal valid
  assert.equal(db.writes.filter((w) => w.op === 'update').length, 1, 'satu update untuk semua bidang')  // Hanya satu update untuk semua bidang
})

// Perilaku: data yang sudah ada (gaji, syarat) tidak ditimpa dan deskripsi yang lebih pendek ditolak.
// Kenapa penting: data bagus hasil sebelumnya tidak boleh diganti data yang lebih buruk.
test('duplikat: data yang sudah ada tidak ditimpa (gaji, syarat) dan deskripsi yang lebih pendek ditolak', async () => {
  const db = new FakeDb({  // Baris lama sudah punya gaji, syarat, dan deskripsi panjang
    jobs: [existing('a', { salary_min: 7_000_000, salary_max: 8_000_000, salary_currency: 'IDR', salary_period: 'month', requirements: ['Syarat lama'], description: 'deskripsi lama yang panjang sekali dan lengkap' })],
  })
  const s = await ingestJobs(db as any, [
    rj({ id: 'a', description: 'pendek', salary_min: 9_000_000, salary_max: 13_000_000, salary_currency: 'IDR', salary_period: 'month', skills: ['Excel'] }),
  ])
  assert.equal(s.duplicates, 1)  // Duplikat terdeteksi
  assert.equal(s.enriched, 0)  // Tidak ada yang diperkaya
  assert.equal(db.writes.length, 0)  // Tidak ada penulisan sama sekali
  const r = db.rows('jobs')[0]  // Ambil baris
  assert.equal(r.salary_min, 7_000_000)  // Gaji lama tetap
  assert.deepEqual(r.requirements, ['Syarat lama'])  // Syarat lama tetap
  assert.equal(r.description, 'deskripsi lama yang panjang sekali dan lengkap')  // Deskripsi lama tetap
})

// Perilaku: match_score kosong tetap diisi (backfill) bersama bidang lain; tanpa bidang lain, updated_at tidak ikut diubah.
test('duplikat: match_score kosong tetap diisi (backfill) bersama bidang lain; tanpa bidang lain tidak ada updated_at', async () => {
  const db = new FakeDb({ jobs: [existing('a', { match_score: null }), existing('b', { match_score: null })] })  // Dua baris lama dengan match_score null
  const s = await ingestJobs(db as any, [  // Simpan dua lowongan
    rj({ id: 'a', match_score: 42, salary_range: 'Rp 5jt - 7jt' }),
    rj({ id: 'b', match_score: 42 }),
  ])
  assert.equal(s.backfilled, 2)  // Dua baris diisi skornya
  assert.equal(s.enriched, 1)  // Hanya satu yang benar-benar diperkaya detailnya
  const [a, b] = db.rows('jobs')  // Ambil kedua baris
  assert.equal(a.match_score, 42)  // Skor terisi 42
  assert.equal(a.salary_min, 5_000_000)  // Gaji terisi dari teks
  assert.equal(b.match_score, 42)  // Skor terisi pada baris kedua
  assert.equal('updated_at' in b, false)  // Baris kedua tanpa updated_at karena hanya skor yang berubah
  assert.deepEqual(db.writes.filter((w) => w.op === 'update').map((w) => Object.keys(w.payload).sort()), [  // Payload update tiap baris, urut abjad
    ['match_score', 'salary_currency', 'salary_max', 'salary_min', 'salary_period', 'updated_at'],
    ['match_score'],
  ])
})

// Perilaku: `detailPatch` hanya mempertimbangkan bidang yang ikut terbaca dari DB.
// Kenapa penting: bila kolom tidak ikut di-select, patch tidak boleh menganggapnya kosong lalu menimpa.
test('detailPatch: hanya bidang yang ikut terbaca dari DB yang dipertimbangkan', () => {
  const job = rj({ id: 'x', description: 'deskripsi baru yang lebih panjang', salary_range: 'Rp 5jt - 7jt', skills: ['SQL'] })  // Lowongan baru dengan deskripsi, gaji, dan skills
  assert.deepEqual(detailPatch({ id: '1' }, job), {})  // Baris DB tanpa bidang detail menghasilkan patch kosong
  assert.deepEqual(Object.keys(detailPatch({ id: '1', salary_min: null }, job)).sort(), ['salary_currency', 'salary_max', 'salary_min', 'salary_period'])  // Baris dengan salary_min null menghasilkan empat kolom gaji
  assert.deepEqual(detailPatch({ id: '1', requirements: null }, job), { requirements: ['SQL'] })  // Baris dengan requirements null menghasilkan syarat dari skills
  assert.deepEqual(detailPatch({ id: '1', requirements: ['sudah'] }, job), {})  // Baris yang sudah punya syarat tidak ditimpa
  assert.deepEqual(detailPatch({ id: '1', description: 'pendek' }, job), { description: 'deskripsi baru yang lebih panjang' })  // Deskripsi lama pendek diganti yang baru
  assert.deepEqual(detailPatch({ id: '1', description: null }, rj({ id: 'y', description: '' })), {})  // Deskripsi baru kosong tidak mengganti apa pun
})

// Perilaku: `requirementsOf` merapikan spasi, membuang duplikat dan butir kosong, memotong 200 karakter, maksimum 20 butir.
test('requirementsOf: rapikan spasi, buang duplikat dan butir kosong, potong 200 karakter, maksimum 20', () => {
  assert.deepEqual(requirementsOf({ requirements: ['  Minimal   S1 ', '', 'Minimal S1', 5 as any] }), ['Minimal S1'])  // Spasi ganda dirapikan, kosong dan duplikat dibuang, angka dibuang
  assert.deepEqual(requirementsOf({ skills: ['SQL'] }), ['SQL'])  // Tanpa syarat, skills dipakai
  assert.deepEqual(requirementsOf({}), [])  // Tanpa keduanya, larik kosong
  assert.equal(requirementsOf({ requirements: ['a'.repeat(300)] })[0].length, 200)  // Butir 300 karakter dipotong 200
  assert.equal(requirementsOf({ skills: Array.from({ length: 40 }, (_, i) => `s${i}`) }).length, 20)  // Empat puluh skills dipotong jadi 20
})

// Kelompok: skema live yang belum punya kolom baru. Tes memastikan simpan tidak gagal total saat migrasi belum dijalankan.
// ---- skema live yang belum punya kolom baru ---------------------------------------------------------------

// Pembungkus FakeDb: kolom di `missing` dianggap tidak ada di skema, jadi insert/select/update menolaknya seperti Postgres sungguhan.
/** Bungkus FakeDb: semua kolom di `missing` dianggap tidak ada di skema (insert/select/update menolaknya). */
function schemaWithout(db: FakeDb, missing: string[]) {  // Mengembalikan objek yang meniru `supabase.from(...)`
  return {
    from(table: string) {
      const q: any = db.from(table)  // Query builder asli dari FakeDb
      const hasMissing = (obj: any) => missing.find((c) => obj && typeof obj === 'object' && c in obj)  // Cari kolom terlarang di payload
      const insert = q.insert.bind(q)  // Simpan insert asli
      q.insert = (payload: any) => {  // Ganti insert dengan versi yang menolak kolom hilang
        const bad = hasMissing(payload)  // Cek payload
        return bad ? Promise.resolve({ error: { code: 'PGRST204', message: `Could not find the '${bad}' column of 'jobs' in the schema cache` } }) : insert(payload)  // Kode galat PGRST204 persis seperti PostgREST saat kolom tidak ada
      }
      const update = q.update.bind(q)  // Simpan update asli
      q.update = (payload: any) => {  // Ganti update
        const bad = hasMissing(payload)  // Cek payload
        if (!bad) return update(payload)  // Tanpa kolom terlarang, teruskan ke asli
        return { eq: async () => ({ error: { code: 'PGRST204', message: `Could not find the '${bad}' column of 'jobs' in the schema cache` } }) }  // Kolom hilang menghasilkan galat PGRST204
      }
      const select = q.select.bind(q)  // Simpan select asli
      q.select = (cols: string, opts?: any) => {  // Ganti select
        const bad = missing.find((c) => cols.includes(c))  // Cari kolom terlarang di daftar kolom
        if (!bad) return select(cols, opts)  // Tanpa kolom terlarang, teruskan ke asli
        return { eq: () => ({ limit: async () => ({ data: null, error: { code: '42703', message: `column jobs.${bad} does not exist` } }) }) }  // Kolom hilang menghasilkan galat Postgres 42703
      }
      return q  // Kembalikan query builder yang sudah dimodifikasi
    },
  }
}

// Perilaku: bila skema tanpa kolom gaji, insert diulang tanpa kolom itu sehingga lowongan tetap tersimpan.
// Kenapa penting: pencarian lowongan tidak boleh mati hanya karena migrasi kolom baru belum jalan di production.
test('skema live tanpa kolom salary_*: insert diulang tanpa kolom itu, lowongan tetap tersimpan', async () => {
  const inner = new FakeDb({ jobs: [] })  // Database dalam
  const s = await ingestJobs(  // Simpan lewat pembungkus tanpa kolom gaji
    schemaWithout(inner, ['salary_min', 'salary_max', 'salary_currency', 'salary_period']) as any,
    [rj({ id: 'a', salary_min: 9e6, salary_max: 13e6, salary_currency: 'IDR', salary_period: 'month', skills: ['SQL'] }), rj({ id: 'b', salary_range: 'Rp 5jt' })],
  )
  assert.equal(s.inserted, 2)  // Dua lowongan tersimpan
  assert.equal(s.failed, 0)  // Tidak ada yang gagal
  const [a, b] = inner.rows('jobs')  // Ambil kedua baris
  assert.equal('salary_min' in a, false)  // Kolom gaji tidak ada
  assert.equal('requirements' in a, false, 'requirements ikut dilepas bersama gaji (satu kelompok kolom detail)')  // requirements ikut dilepas bersama gaji karena satu kelompok kolom detail
  assert.equal(a.match_score, 50)  // match_score tetap tersimpan
  assert.equal('salary_min' in b, false)  // Baris kedua juga tanpa kolom gaji
})

// Perilaku: tanpa kolom detail, duplikat tetap terdeteksi dan match_score tetap diisi.
test('skema live tanpa kolom detail: duplikat tetap terdeteksi dan match_score tetap diisi', async () => {
  const inner = new FakeDb({ jobs: [existing('a', { match_score: null })] })  // Baris lama dengan skor kosong
  const s = await ingestJobs(schemaWithout(inner, ['salary_min']) as any, [rj({ id: 'a', match_score: 42, salary_range: 'Rp 5jt - 7jt' }), rj({ id: 'b' })])  // Simpan lowongan duplikat dan satu baru lewat skema tanpa kolom salary_min
  assert.equal(s.duplicates, 1)  // Duplikat terdeteksi
  assert.equal(s.inserted, 1)  // Satu lowongan baru masuk
  assert.equal(s.enriched, 0)  // Tidak ada detail yang dilengkapi karena kolom tidak ada
  assert.equal(s.backfilled, 1)  // Skor tetap diisi
  assert.equal(inner.rows('jobs').find((r) => r.id === 'row-a')!.match_score, 42)  // Skor baris lama menjadi 42
})
