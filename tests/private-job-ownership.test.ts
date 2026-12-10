// Tes integrasi ringan untuk isolasi lowongan PRIBADI di tabel jobs: rute api/routes/jobs.ts dan services/job-ingest.service.ts.
// Jenis: Fastify app.inject dengan database palsu yang meniru query builder Supabase (select, eq, gt, limit, insert, update). Jalankan: npx tsx --test tests/private-job-ownership.test.ts
// Konsep: backend memakai service role (melewati RLS), jadi pemeriksaan pemilik harus ada di kode; pengguna lain harus dapat 404 pada baris privat milik orang lain, dan dedupe tidak boleh menimpa baris privat.
// Padanan Laravel: feature test policy ($user->can('view', $job)) dengan dua pengguna berbeda; abort(404) untuk bukan pemilik.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import Fastify from 'fastify'  // Fastify untuk tes rute
import { jobRoutes } from '../api/routes/jobs.js'  // rute lowongan yang diuji
import { ingestJobs } from '../services/job-ingest.service.js'  // pemasuk lowongan dari portal (dedupe via external_url)

const OWNER_ID = '11111111-1111-4111-8111-111111111111'  // id pengguna pemilik baris privat
const OTHER_ID = '22222222-2222-4222-8222-222222222222'  // id pengguna lain (bukan pemilik)

// Bentuk baris tabel jobs yang dipakai di tes ini.
interface FakeJobRow {
  id: string  // id baris
  title: string  // judul
  company: string
  location: string
  description: string
  platform_source: string  // portal sumber
  external_url: string  // tautan asli (dipakai untuk dedupe)
  status: string  // status aktif
  visibility?: 'public' | 'private'  // publik atau privat
  created_by?: string | null  // pemilik baris privat (null untuk publik)
  salary_min?: number | null  // kolom gaji
  salary_max?: number | null
  salary_currency?: string | null
  salary_period?: string | null
  match_score?: number | null  // skor kecocokan
  requirements?: string[]
}

// Pembantu: database palsu berbantuan rantai query ala Supabase; preMigration meniru kolom visibility/created_by yang belum ada.
function makeFakeJobsDb(rows: FakeJobRow[], opts: { preMigration?: boolean } = {}) {
  const inserted: Record<string, any>[] = []  // baris yang pernah disisipkan
  const updated: Array<{ id: string; patch: Record<string, any> }> = []  // pembaruan yang pernah dilakukan

  const checkColumns = (cols: string) => {  // pemeriksa kolom: sebelum migrasi kolom baru memicu galat
    if (opts.preMigration && /\b(?:visibility|created_by)\b/.test(cols)) {  // bila memilih kolom baru
      return { code: '42703', message: 'column jobs.visibility does not exist' }  // galat kolom tidak ada (42703)
    }
    return null  // tanpa galat
  }

  const db: any = {  // objek db tiruan
    from(table: string) {  // tiruan from()
      assert.equal(table, 'jobs')  // hanya tabel jobs
      let selectedCols = '*'  // kolom yang dipilih
      const filters: Array<(r: FakeJobRow) => boolean> = []  // daftar filter
      let lim: number | null = null  // batas jumlah baris

      const chain: any = {  // rantai query
        select(cols: string) {  // tiruan select
          selectedCols = cols  // catat kolom
          return chain  // lanjut berantai
        },
        eq(col: string, val: unknown) {  // tiruan eq
          filters.push((r: any) => r[col] === val)  // tambah filter sama dengan
          return chain  // lanjut berantai
        },
        gt(col: string, val: number) {  // tiruan gt
          filters.push((r: any) => typeof r[col] === 'number' && r[col] > val)  // filter lebih besar dari
          return chain  // lanjut berantai
        },
        or() {  // tiruan or (diabaikan)
          return chain  // lanjut berantai
        },
        limit(n: number) {  // tiruan limit
          lim = n  // simpan batas
          return chain  // lanjut berantai
        },
        maybeSingle: async () => {  // maybeSingle: ambil satu baris atau null
          const colErr = checkColumns(selectedCols)  // cek kolom
          if (colErr) return { data: null, error: colErr }  // galat bila kolom tidak ada
          const hit = rows.find((r) => filters.every((f) => f(r))) ?? null  // baris pertama yang lolos semua filter
          return { data: hit ? { ...hit } : null, error: null }  // kembalikan salinan
        },
        then(resolve: (v: any) => void, reject?: (e: any) => void) {  // then: dieksekusi saat di-await
          const colErr = checkColumns(selectedCols)  // cek kolom
          if (colErr) return Promise.resolve({ data: null, error: colErr }).then(resolve, reject)  // galat bila kolom tidak ada
          let out = rows.filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }))  // baris yang lolos filter
          if (lim !== null) out = out.slice(0, lim)  // terapkan limit
          return Promise.resolve({ data: out, error: null }).then(resolve, reject)  // kembalikan hasil
        },
        insert(row: Record<string, any>) {  // tiruan insert
          inserted.push(row)  // catat
          rows.push({ id: `inserted-${inserted.length}`, ...row } as FakeJobRow)  // tambahkan baris dengan id palsu
          return Promise.resolve({ data: null, error: null })  // sukses
        },
        update(patch: Record<string, any>) {  // tiruan update
          return {  // mengembalikan rantai eq
            eq(_col: string, id: string) {  // eq pada id
              updated.push({ id, patch })  // catat pembaruan
              const target = rows.find((r) => r.id === id)  // cari baris sasaran
              if (target) Object.assign(target, patch)  // terapkan perubahan
              return {
                select() {  // select berantai
                  return {  // maybeSingle
                    maybeSingle: async () => ({ data: target ? { ...target } : null, error: null }),  // balas baris yang diubah
                  }
                },
                then(resolve: (v: any) => void, reject?: (e: any) => void) {  // then setelah update
                  return Promise.resolve({ data: null, error: null }).then(resolve, reject)  // sukses
                },
              }
            },
          }
        },
      }
      return chain  // kembalikan rantai
    },
  }
  return { db, inserted, updated }  // kembalikan db dan catatan
}

// Pembantu: bangun aplikasi Fastify yang menganggap pengguna login bernama userId.
async function buildApp(db: any, userId: string) {
  const app = Fastify()  // aplikasi
  app.addHook('preHandler', async (req) => {  // pengait sebelum handler
    ;(req as any).user = { id: userId }  // pengguna login palsu
  })
  await app.register(jobRoutes, {  // rute lowongan dengan database suntikan
    prefix: '/api/jobs',  // awalan /api/jobs
    db,  // database palsu
    fetchImpl: (async () => new Response('<html></html>', { status: 200 })) as typeof fetch,  // fetch palsu agar tidak ada jaringan
  })
  return app  // kembalikan aplikasi
}

// Perilaku: baris privat hanya bisa diakses pemiliknya pada rute channel, enrich, dan jumlah serupa; pengguna lain mendapat 404, baris publik tetap terbuka.
test('Isolasi lowongan privat (service role): /:id/channel, /:id/enrich, /:id/salary-benchmark -> 404 untuk user lain, 200 untuk pemilik', async () => {
  const privateRow: FakeJobRow = {  // baris privat milik pemilik
    id: 'job-priv-owner',  // id baris
    title: 'Backend Engineer',
    company: 'PT Rahasia Privat',
    location: 'Jakarta',
    description: 'Lowongan privat dari poster HR.',
    platform_source: 'off_portal_poster',  // dari poster
    external_url: 'https://docs.google.com/forms/d/e/1FAIpQLSePriv/viewform',  // tautan Google Forms
    status: 'active',
    visibility: 'private',  // privat
    created_by: OWNER_ID,  // dimiliki OWNER
    salary_min: 18_000_000,
    salary_max: 22_000_000,
    salary_currency: 'IDR',
    salary_period: 'month',
  }
  const publicRow: FakeJobRow = {  // baris publik
    id: 'job-pub-1',
    title: 'Backend Engineer',
    company: 'PT Publik',
    location: 'Jakarta',
    description: 'Lowongan publik.',
    platform_source: 'greenhouse',  // dari Greenhouse
    external_url: 'https://boards.greenhouse.io/publik/jobs/1',
    status: 'active',
    visibility: 'public',  // publik
    created_by: null,  // tanpa pemilik
    salary_min: 15_000_000,
    salary_max: 19_000_000,
    salary_currency: 'IDR',
    salary_period: 'month',
  }

  const { db } = makeFakeJobsDb([privateRow, publicRow])  // database palsu dengan dua baris
  const appOwner = await buildApp(db, OWNER_ID)  // aplikasi untuk pemilik
  const appOther = await buildApp(db, OTHER_ID)  // aplikasi untuk pengguna lain

  try {  // try/finally untuk menutup aplikasi
    // 1. GET /:id/channel
    const chOther = await appOther.inject({ method: 'GET', url: '/api/jobs/job-priv-owner/channel' })  // pengguna lain minta channel baris privat
    assert.equal(chOther.statusCode, 404, 'user lain harus dapat 404 pada /:id/channel')  // harus 404
    const chOwner = await appOwner.inject({ method: 'GET', url: '/api/jobs/job-priv-owner/channel' })  // pemilik minta channel
    assert.equal(chOwner.statusCode, 200, 'pemilik harus dapat 200 pada /:id/channel')  // harus 200
    assert.equal(chOwner.json().platform, 'google_forms')  // platform terdeteksi Google Forms

    // 2. POST /:id/enrich
    const enOther = await appOther.inject({ method: 'POST', url: '/api/jobs/job-priv-owner/enrich' })  // pengguna lain minta enrich
    assert.equal(enOther.statusCode, 404, 'user lain harus dapat 404 pada /:id/enrich')  // harus 404
    const enOwner = await appOwner.inject({ method: 'POST', url: '/api/jobs/job-priv-owner/enrich' })  // pemilik minta enrich
    assert.equal(enOwner.statusCode, 200, 'pemilik harus dapat 200 pada /:id/enrich')  // harus 200

    // 3. GET /:id/salary-benchmark (baik target maupun pool pembanding!)
    const sbOther = await appOther.inject({ method: 'GET', url: '/api/jobs/job-priv-owner/salary-benchmark' })  // pengguna lain minta jumlah serupa
    assert.equal(sbOther.statusCode, 404, 'user lain harus dapat 404 pada /:id/salary-benchmark')  // harus 404
    const sbOwner = await appOwner.inject({ method: 'GET', url: '/api/jobs/job-priv-owner/salary-benchmark' })  // pemilik minta jumlah serupa
    assert.equal(sbOwner.statusCode, 200, 'pemilik harus dapat 200 pada /:id/salary-benchmark')  // harus 200

    // Saat user lain meminta benchmark untuk lowongan publik, baris privat OWNER tidak ikut masuk sampel n!
    const sbPubOther = await appOther.inject({ method: 'GET', url: '/api/jobs/job-pub-1/salary-benchmark' })  // jumlah serupa untuk baris publik
    assert.equal(sbPubOther.statusCode, 200)  // 200 OK
    assert.equal(sbPubOther.json().n, 0, 'baris privat milik user lain tidak boleh bocor ke sampel salary-benchmark')  // baris privat milik orang lain tidak terhitung
  } finally {
    await appOwner.close()  // tutup aplikasi pemilik
    await appOther.close()  // tutup aplikasi pengguna lain
  }
})

// Perilaku: kompatibilitas pra-migrasi; semua rute tetap bekerja saat kolom visibility dan created_by belum ada.
test('Kompatibilitas pra-migrasi: seluruh rute tetap bekerja saat kolom visibility & created_by belum ada di DB', async () => {
  const preRow: FakeJobRow = {  // baris lama tanpa kolom baru
    id: 'job-pre-1',
    title: 'Frontend Engineer',
    company: 'PT Lama',
    location: 'Bandung',
    description: 'Lowongan sebelum migrasi.',
    platform_source: 'greenhouse',
    external_url: 'https://boards.greenhouse.io/lama/jobs/1',
    status: 'active',
  }
  const { db } = makeFakeJobsDb([preRow], { preMigration: true })  // database pra-migrasi
  const app = await buildApp(db, OTHER_ID)  // aplikasi untuk pengguna lain
  try {
    assert.equal((await app.inject({ method: 'GET', url: '/api/jobs/job-pre-1/channel' })).statusCode, 200)  // rute channel tetap jalan
    assert.equal((await app.inject({ method: 'POST', url: '/api/jobs/job-pre-1/enrich' })).statusCode, 200)  // rute enrich tetap jalan
    assert.equal((await app.inject({ method: 'GET', url: '/api/jobs/job-pre-1/salary-benchmark' })).statusCode, 200)  // rute serupa tetap jalan
  } finally {
    await app.close()  // tutup aplikasi
  }
})

// Perilaku: dedupe berbasis external_url tidak pernah mencocokkan atau menimpa baris privat milik pengguna; baris publik baru tetap disisipkan.
test('job-ingest dedupe via external_url: tidak pernah mencocokkan atau menimpa lowongan privat pengguna, tetap dedupe baris publik & pra-migrasi', async () => {
  const sharedUrl = 'https://boards.greenhouse.io/acme/jobs/777'  // tautan yang sama dengan baris privat
  const privateRow: FakeJobRow = {  // baris privat dengan tautan itu
    id: 'job-priv-777',
    title: 'Data Engineer (Catatan Pribadi)',
    company: 'PT Acme',
    location: 'Jakarta',
    description: 'Catatan pribadi user',
    platform_source: 'off_portal_link',
    external_url: sharedUrl,
    status: 'active',
    visibility: 'private',  // privat
    created_by: OWNER_ID,  // milik OWNER
    match_score: null,
  }

  const { db, inserted, updated } = makeFakeJobsDb([privateRow])  // database palsu
  const summary = await ingestJobs(db, [  // masukkan lowongan publik dari Greenhouse
    {
      id: 'ext-1',  // id eksternal
      title: 'Data Engineer',
      company: 'PT Acme',
      location: 'Jakarta',
      description: 'Deskripsi resmi panjang dari papan publik Greenhouse.',  // deskripsi resmi
      platform: 'greenhouse',
      url: sharedUrl,  // tautan sama
      apply_url: sharedUrl,
      match_score: 88,
    } as any,
  ])

  assert.equal(summary.inserted, 1, 'baris publik baru harus disisipkan, tidak dianggap duplikat dari baris privat')  // publik baru disisipkan
  assert.equal(summary.duplicates, 0)  // tidak ada duplikat
  assert.equal(updated.length, 0, 'baris privat milik pengguna tidak boleh diubah oleh job-ingest')  // baris privat tidak diperbarui
  assert.equal(inserted.length, 1)  // satu baris disisipkan

  // Jalankan ulang: sekarang baris publik sudah ada -> terdeteksi sebagai duplikat (bukan insert ganda)
  const summary2 = await ingestJobs(db, [  // masukkan lagi lowongan yang sama
    {
      id: 'ext-2',
      title: 'Data Engineer',
      company: 'PT Acme',
      location: 'Jakarta',
      description: 'Deskripsi resmi.',
      platform: 'greenhouse',
      url: sharedUrl,
      apply_url: sharedUrl,
      match_score: 90,
    } as any,
  ])
  assert.equal(summary2.inserted, 0)  // tidak disisipkan lagi
  assert.equal(summary2.duplicates, 1)  // dianggap duplikat

  // Pra-migrasi (kolom visibility belum ada): dedupe tetap jalan normal tanpa galat
  const pre = makeFakeJobsDb([{ ...privateRow, visibility: undefined, created_by: undefined }], { preMigration: true })  // database pra-migrasi dengan baris lama
  const summaryPre = await ingestJobs(pre.db, [  // masukkan lowongan
    {
      id: 'ext-3',
      title: 'Data Engineer',
      company: 'PT Acme',
      location: 'Jakarta',
      description: 'Deskripsi.',
      platform: 'greenhouse',
      url: sharedUrl,
      apply_url: sharedUrl,
      match_score: 80,
    } as any,
  ])
  assert.equal(summaryPre.duplicates, 1)  // dianggap duplikat
  assert.equal(summaryPre.inserted, 0)  // tidak disisipkan
})
