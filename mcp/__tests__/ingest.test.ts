// FILE TES: mcp/__tests__/ingest.test.ts. Menguji services/job-ingest.service.ts (ingestJobs): menyimpan hasil pencarian ke tabel `jobs`.
// Jenis: tes unit dengan klien Supabase PALSU (tanpa database sungguhan). Cara menjalankan: `npx tsx --test mcp/__tests__/ingest.test.ts`.
// Padanan Laravel: seperti tes Eloquent dengan model/DB dipalsukan; `Job::firstOrCreate(['external_url' => ...])` = logika "lewati duplikat" di sini.
// Hal yang dijamin: duplikat (menurut external_url) tidak disimpan dua kali, kolom yang belum ada di skema live tidak menggagalkan penyimpanan,
// nilai enum yang tidak dikenal dinormalkan, dan match_score yang kosong pada baris lama diisi tanpa menimpa yang sudah ada.
import { test } from 'node:test'  // test dari node:test (konsep: lihat aggregation.test.ts)
import assert from 'node:assert/strict'  // assert strict
import { ingestJobs } from '../../services/job-ingest.service.js'  // fungsi yang diuji: menyimpan daftar lowongan ke tabel jobs
import type { RankedJob } from '../../services/job-aggregation.service.js'  // tipe lowongan yang sudah diberi skor (hanya tipe)

/**
 * Uji penyimpanan hasil agregasi ke tabel `jobs` dengan klien Supabase palsu:
 * dedupe berdasarkan external_url, fallback bila kolom tambahan belum ada di skema,
 * dan normalisasi nilai enum (type/workplace_type).
 */

// Supabase palsu: meniru rantai query `from('jobs').select().eq().limit()`, `.update().eq()`, dan `.insert()` dalam memori.
// Dipalsukan supaya tes cepat dan tidak menyentuh database production; yang asli akan menulis/membaca tabel jobs sungguhan.
function fakeSupabase(opts: {
  existingUrls?: string[]
  /** url -> match_score yang sudah tersimpan pada baris lama (default null). */
  existingScores?: Record<string, number | null>
  rejectExtras?: boolean
  /** Skema live tanpa kolom match_score. */
  noScoreColumn?: boolean
}) {
  const rows: any[] = []  // baris yang dimasukkan (hasil insert)
  const updates: Array<{ id: string; patch: any }> = []  // catatan update yang diminta (id + perubahan)
  const existing = new Set(opts.existingUrls ?? [])  // kumpulan external_url yang dianggap sudah ada di DB
  const scores = new Map<string, number | null>(Object.entries(opts.existingScores ?? {}))  // peta url -> match_score lama
  const client = {  // objek klien palsu
    from(table: string) {  // from(table): tes memastikan hanya tabel 'jobs' yang disentuh
      assert.equal(table, 'jobs')  // gagal kalau kode menyentuh tabel lain
      return {
        // select().eq().limit() = padanan SQL: SELECT id, match_score FROM jobs WHERE external_url = ? LIMIT 1
        select(cols: string) {
          return {
            eq(_col: string, url: string) {
              return {
                limit: async () => {
                  if (opts.noScoreColumn && /match_score/.test(cols)) {  // meniru skema live tanpa kolom match_score: Postgres menjawab error 42703 (kolom tidak ada)
                    return { data: null, error: { code: '42703', message: 'column jobs.match_score does not exist' } }
                  }
                  const hit = existing.has(url) ? [{ id: `id:${url}`, match_score: scores.get(url) ?? null }] : []  // bila URL sudah ada: kembalikan satu baris lama; kalau tidak, daftar kosong
                  return { data: hit, error: null }  // bentuk balasan Supabase: { data, error }
                },
              }
            },
          }
        },
        // update(patch).eq('id', id) = padanan SQL: UPDATE jobs SET <patch> WHERE id = ?
        update(patch: any) {
          return {
            async eq(_col: string, id: string) {
              updates.push({ id, patch })  // catat update untuk diperiksa tes
              return { error: null }  // update sukses
            },
          }
        },
        // insert(row) = padanan SQL: INSERT INTO jobs (...) VALUES (...)
        async insert(row: any) {
          if (opts.rejectExtras && ('posted_at' in row || 'from_ats' in row)) {  // meniru skema live yang belum punya kolom posted_at/from_ats (PostgREST error PGRST204)
            return { error: { code: 'PGRST204', message: "Could not find the 'from_ats' column of 'jobs' in the schema cache" } }
          }
          if (opts.noScoreColumn && 'match_score' in row) {  // meniru skema tanpa kolom match_score
            return { error: { code: 'PGRST204', message: "Could not find the 'match_score' column of 'jobs' in the schema cache" } }
          }
          rows.push(row)  // simpan baris
          existing.add(row.external_url)  // tandai URL sebagai sudah ada (dedupe dalam batch yang sama)
          scores.set(row.external_url, row.match_score ?? null)  // simpan skor yang disimpan
          return { error: null }  // insert sukses
        },
      }
    },
  }
  return { client: client as any, rows, updates }  // kembalikan klien palsu dan catatannya (klien dipaksa tipe any)
}

// Pabrik data (seperti Factory Laravel): satu lowongan hasil agregasi dengan nilai bawaan; `...p` menimpa dari pemanggil.
const rj = (p: Partial<RankedJob> & { id: string }): RankedJob => ({
  title: 'Data Analyst',
  company: 'PT Uji',
  location: 'Jakarta',
  description: 'desc',
  url: `https://example.test/${p.id}`,
  platform: 'kalibrr',
  relevance: 50,
  match_score: 50,
  matchedKeywords: [],
  matchedSkills: [],
  ...p,
})

// TES: duplikat dilewati, kolom terbukti diisi, enum dinormalkan.
// Bug yang dicegah: lowongan yang sama tersimpan berulang, atau nilai jenis/lokasi kerja aneh merusak kolom enum.
test('ingestJobs: lewati duplikat, isi kolom terbukti, normalisasi enum', async () => {
  const { client, rows } = fakeSupabase({ existingUrls: ['https://example.test/old'] })  // klien palsu dengan satu URL lama
  const s = await ingestJobs(client, [  // simpan empat lowongan
    rj({ id: 'old' }),  // lowongan lama (duplikat dengan DB)
    rj({ id: 'n1', job_type: 'internship', work_type: 'remote', posted_at: '2026-09-30T00:00:00Z' }),  // lowongan baru dengan jenis magang, remote, dan tanggal terbit
    rj({ id: 'n2', job_type: 'weird', work_type: 'onsite', platform: 'greenhouse', apply_url: 'https://example.test/n2/apply' }),  // jenis tak dikenal ('weird') + platform ATS dengan apply_url sendiri
    rj({ id: 'n1' }), // duplikat dalam batch yang sama
  ])
  assert.equal(s.attempted, 4)  // empat dicoba
  assert.equal(s.inserted, 2)  // dua tersimpan
  assert.equal(s.duplicates, 2)  // dua duplikat
  assert.equal(s.failed, 0)  // tak ada yang gagal
  assert.deepEqual(s.byPlatform.kalibrr, { inserted: 1, duplicates: 2, failed: 0 })  // rekap per platform kalibrr
  assert.equal(rows[0].type, 'internship')  // jenis 'internship' dipertahankan
  assert.equal(rows[0].workplace_type, 'remote')  // tipe kerja 'remote' dipertahankan
  assert.equal(rows[0].from_ats, false)  // bukan ATS: from_ats false
  assert.equal(rows[1].type, 'full-time') // nilai tak dikenal -> default
  assert.equal(rows[1].workplace_type, null)  // tipe kerja 'onsite' tidak ada di enum: null
  assert.equal(rows[1].external_url, 'https://example.test/n2/apply')  // external_url memakai alamat formulir (apply_url)
  assert.equal(rows[1].from_ats, true)  // platform ATS: from_ats true
  assert.equal(rows[1].platform_source, 'greenhouse')  // sumber platform dicatat
  assert.equal(s.backfilled, 1) // 'old' ada di DB tanpa skor; 'n1' kedua sudah punya skor dari penyisipan pertama
})

// TES: bila skema live belum punya kolom tambahan, penyimpanan diulang tanpa kolom itu.
test('ingestJobs: fallback tanpa kolom tambahan bila skema live belum punya', async () => {
  const { client, rows } = fakeSupabase({ rejectExtras: true })  // klien palsu yang menolak kolom tambahan
  const s = await ingestJobs(client, [rj({ id: 'a', posted_at: '2026-09-01' }), rj({ id: 'b' })])  // simpan dua lowongan
  assert.equal(s.inserted, 2)  // keduanya tersimpan lewat jalur cadangan
  assert.equal(s.failed, 0)  // tidak ada yang gagal
  assert.ok(rows.every((r) => !('posted_at' in r) && !('from_ats' in r)))  // kolom tambahan memang tidak ikut terkirim
})

// TES: match_score disimpan sebagai bilangan bulat 0-100, atau null bila tidak ada dasar penilaian.
test('ingestJobs: match_score ikut disimpan (bulat, terjepit 0-100, null bila tidak ada dasar penilaian)', async () => {
  const { client, rows } = fakeSupabase({})  // klien palsu
  await ingestJobs(client, [  // tujuh skor uji: normal, desimal, di atas 100, negatif, null, NaN, nol
    rj({ id: 's1', match_score: 83 }),
    rj({ id: 's2', match_score: 83.6 }),
    rj({ id: 's3', match_score: 140 }),
    rj({ id: 's4', match_score: -5 }),
    rj({ id: 's5', match_score: null }),
    rj({ id: 's6', match_score: Number.NaN }),
    rj({ id: 's7', match_score: 0 }),
  ])
  assert.deepEqual(rows.map((r) => r.match_score), [83, 84, 100, 0, null, null, 0])  // dibulatkan, dijepit ke 0-100, null/NaN jadi null, 0 tetap 0
  assert.ok(rows.every((r) => r.match_score === null || Number.isInteger(r.match_score)))  // semua skor null atau bilangan bulat
})

// TES: duplikat dengan skor kosong diisi; yang sudah punya skor tidak ditimpa.
test('ingestJobs: duplikat dengan match_score kosong diisi; yang sudah punya skor tidak ditimpa', async () => {
  const { client, rows, updates } = fakeSupabase({  // tiga URL sudah ada di DB, hanya satu yang punya skor (91)
    existingUrls: ['https://example.test/kosong', 'https://example.test/terisi', 'https://example.test/tanpa-skor'],
    existingScores: { 'https://example.test/terisi': 91 },
  })
  const s = await ingestJobs(client, [  // simpan tiga lowongan duplikat
    rj({ id: 'kosong', match_score: 42 }),  // skor lama kosong: harus diisi 42
    rj({ id: 'terisi', match_score: 10 }),  // skor lama sudah 91: tidak boleh ditimpa
    rj({ id: 'tanpa-skor', match_score: null }),  // skor baru null: tak ada yang diisi
  ])
  assert.equal(rows.length, 0)  // tak ada insert baru
  assert.equal(s.duplicates, 3)  // tiga duplikat
  assert.equal(s.backfilled, 1)  // hanya satu yang diisi
  assert.deepEqual(updates, [{ id: 'id:https://example.test/kosong', patch: { match_score: 42 } }])  // satu update: hanya baris 'kosong', patch berisi match_score 42
})

// TES: skema live tanpa kolom match_score tetap menyimpan lowongan baru dan mendeteksi duplikat.
test('ingestJobs: skema live tanpa kolom match_score -> lowongan tetap tersimpan dan duplikat tetap terdeteksi', async () => {
  const { client, rows, updates } = fakeSupabase({ noScoreColumn: true, existingUrls: ['https://example.test/old'] })  // klien palsu tanpa kolom match_score, dengan satu URL lama
  const s = await ingestJobs(client, [rj({ id: 'old', match_score: 70 }), rj({ id: 'baru', match_score: 70 })])  // simpan satu lama dan satu baru
  assert.equal(s.inserted, 1)  // yang baru tersimpan
  assert.equal(s.duplicates, 1)  // yang lama dilewati sebagai duplikat
  assert.equal(s.failed, 0)  // tak ada gagal
  assert.equal(updates.length, 0)  // tak ada update (kolom tak ada)
  assert.ok(!('match_score' in rows[0]))  // baris baru tidak membawa match_score
})

// TES: baris lama dengan URL halaman perusahaan tidak diinsert ganda; external_url dipindah ke formulir Greenhouse.
test('baris lama dengan url halaman perusahaan: tidak diinsert ganda, external_url dipindah ke formulir Greenhouse', async () => {
  const oldUrl = 'https://careers.datadoghq.com/detail/7131726/?gh_jid=7131726'  // URL lama (halaman karier perusahaan)
  const { client, rows, updates } = fakeSupabase({ existingUrls: [oldUrl] })  // klien palsu yang sudah menyimpan URL lama
  const s = await ingestJobs(client, [rj({ id: 'gh1', platform: 'greenhouse', url: oldUrl, apply_url: 'https://job-boards.greenhouse.io/embed/job_app?for=datadog&token=7131726' })])  // lowongan Greenhouse dengan apply_url berbeda dari URL lama
  assert.equal(rows.length, 0)  // tak ada baris baru
  assert.equal(s.duplicates, 1)  // dihitung duplikat
  assert.equal(updates.length, 1)  // satu update
  assert.equal(updates[0].id, `id:${oldUrl}`)  // update ditujukan ke baris lama
  assert.equal(updates[0].patch.external_url, 'https://job-boards.greenhouse.io/embed/job_app?for=datadog&token=7131726')  // external_url diganti ke alamat formulir Greenhouse
})

// STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (mcp/__tests__/ingest.test.ts) | E2E BELUM
// TES: lowongan Teamtailor dan Manatal disimpan dengan external_url = alamat formulir dan from_ats true.
test('REQ-059: lowongan Teamtailor dan Manatal disimpan dengan external_url = alamat formulir dan from_ats true', async () => {
  const { client, rows } = fakeSupabase({})  // klien palsu
  const s = await ingestJobs(client, [  // simpan dua lowongan
    rj({
      id: 'tt1',
      platform: 'teamtailor',
      url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub',
      apply_url: 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new',
    }),
    rj({
      id: 'mn1',
      platform: 'manatal',
      url: 'https://www.careers-page.com/mamikos/job/5WW994R',
      apply_url: 'https://www.careers-page.com/mamikos/job/5WW994R/apply',
    }),
  ])
  assert.equal(s.inserted, 2)  // dua tersimpan
  assert.deepEqual(rows.map((r) => [r.platform_source, r.from_ats, r.external_url]), [  // tiap baris: sumber, from_ats, external_url
    ['teamtailor', true, 'https://sdg.teamtailor.com/jobs/8819526-head-of-ai-hub/applications/new'],  // Teamtailor memakai /applications/new
    ['manatal', true, 'https://www.careers-page.com/mamikos/job/5WW994R/apply'],  // Manatal memakai /apply
  ])
})
