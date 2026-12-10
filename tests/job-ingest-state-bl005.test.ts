// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// Tes unit: penyimpanan hasil pencarian (services/job-ingest.service.ts) memberi penanda detail_state dan tetap berhasil bila kolom itu belum ada di database.
// Jenis: unit; klien database diganti objek palsu yang menolak kolom tertentu seperti PostgREST. Masukan = lowongan Dealls dari jawaban API asli (fixture). Jalan: `npx tsx --test` pada file ini.
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { ingestJobs, initialDetailState } from '../services/job-ingest.service.ts'  // ingestJobs: simpan lowongan ke tabel jobs; initialDetailState: tentukan penanda awal
import type { RankedJob } from '../services/job-aggregation.service.ts'  // tipe lowongan yang sudah diberi skor
import { normalizeDeallsJob } from '../mcp/dealls/index.ts'  // normalizeDeallsJob: ubah dokumen Dealls ke bentuk lowongan baku
import { searchDocs } from './helpers/deallsBl005.ts'  // fixture dokumen pencarian Dealls

/**
 * BL-005: baris baru dari hasil pencarian diberi penanda jobs.detail_state. Masukannya hasil normalizeDeallsJob dari jawaban API Dealls
 * ASLI (4 Des 2026), jadi bentuknya sama dengan yang disimpan production. Kolom detail_state belum ada di production sebelum migrasi:
 * penyimpanan harus tetap berhasil tanpa kolom itu.
 */

const ranked = (doc: any): RankedJob => ({ ...normalizeDeallsJob(doc)!, relevance: 50, match_score: 50, matchedKeywords: [], matchedSkills: [] })  // ranked: ubah dokumen fixture menjadi lowongan berskor
const [dexa, analyst] = searchDocs.map(ranked)  // dua lowongan contoh (Dexa dan analis)

// fakeDb: klien Supabase palsu; insert gagal dengan kode PGRST204 bila baris memuat kolom yang dianggap belum ada.
function fakeDb(opts: { missingColumns?: string[] } = {}) {
  const rows: any[] = []  // baris yang berhasil disimpan
  let attempts = 0  // penghitung percobaan insert
  const client = {  // objek klien
    from(table: string) {  // from('jobs') saja yang valid
      assert.equal(table, 'jobs')
      return {  // select untuk cek duplikat: tidak ada
        select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
        async insert(row: any) {  // insert: hitung percobaan
          attempts++
          const missing = opts.missingColumns?.find((column) => column in row)  // kolom terlarang yang ada di baris
          if (missing) {  // ada: kembalikan error "kolom tidak ditemukan"
            return { error: { code: 'PGRST204', message: "Could not find the '" + missing + "' column of 'jobs' in the schema cache" } }  // pesan mirip PostgREST
          }
          rows.push(row)  // tidak ada masalah: simpan baris
          return { error: null }  // sukses
        },
      }
    },
  }
  return { client: client as any, rows, attempts: () => attempts }  // kembalikan klien, baris, dan penghitung
}

// Perilaku: lowongan ringkasan (satu tag skill atau tanpa skill) tersimpan dengan detail_state pending.
// Dicegah: kartu /jobs menampilkan skor perkiraan seolah final padahal detail belum dibaca.
test('data nyata: Dexa (satu tag skill) dan BitHealth (tanpa skill) tersimpan ringkasan, jadi pending', async () => {
  assert.equal(dexa.title, 'Software Quality Assurance Engineer')  // judul Dexa sesuai fixture
  assert.deepEqual(dexa.skills, ['QA Automation'])  // hanya satu tag skill
  assert.equal(analyst.skills, undefined)  // tanpa skill: undefined
  assert.equal(initialDetailState(dexa), 'pending')  // Dexa pending
  assert.equal(initialDetailState(analyst), 'pending')  // analis pending

  const db = fakeDb()  // DB palsu normal
  const s = await ingestJobs(db.client, [dexa, analyst])  // simpan keduanya
  assert.equal(s.inserted, 2)  // harapan: 2 tersimpan
  assert.deepEqual(db.rows.map((r) => r.detail_state), ['pending', 'pending'])  // harapan: penanda pending di dua baris
  assert.equal(db.rows[0].description, 'Software Quality Assurance Engineer — Dexa Group (Tangerang Selatan)')  // harapan: deskripsi ringkas dibentuk dari judul, perusahaan, kota
  assert.deepEqual(db.rows[0].requirements, ['QA Automation'])  // harapan: syarat hanya tag skill
  assert.ok(!('requirements' in db.rows[1]), 'BL-022: tanpa tag di pencarian, requirements tidak terisi sama sekali')  // harapan: tanpa tag, kolom requirements tidak ada sama sekali
})

// Perilaku: lowongan yang sudah lengkap sejak pencarian ditandai complete; sumber yang detailnya tidak diambil server tanpa penanda (null).
test('lowongan yang sudah lengkap sejak pencarian ditandai complete; sumber yang detailnya tidak diambil server tanpa penanda', () => {
  const long = 'Tanggung jawab dan kualifikasi lengkap. '.repeat(20)  // deskripsi panjang
  assert.equal(initialDetailState({ ...dexa, description: long, requirements: ['Menguasai SQL dan Python untuk analisis data', 'Pengalaman minimal 2 tahun sebagai analis'] }), 'complete')  // deskripsi panjang dan syarat nyata: complete
  // Deskripsi panjang tetapi syarat hanya tag: masih pending (syaratnya belum nyata).
  assert.equal(initialDetailState({ ...dexa, description: long }), 'pending')  // harapan: pending
  for (const platform of ['greenhouse', 'lever', 'glints', 'kalibrr', 'linkedin']) assert.equal(initialDetailState({ ...dexa, platform }), null, platform)  // platform lain: tanpa penanda
  assert.equal(initialDetailState({ ...dexa, platform: 'jobstreet' }), 'pending')  // harapan: jobstreet pending
})

// Perilaku: pada skema production sebelum migrasi, sisipan diulang tanpa kolom detail_state dan tetap berhasil.
// Dicegah: pencarian gagal total hanya karena satu kolom baru belum dimigrasi.
test('skema production sebelum migrasi (kolom detail_state belum ada): sisipan diulang tanpa kolom itu dan tetap berhasil', async () => {
  const db = fakeDb({ missingColumns: ['detail_state'] })  // DB palsu yang menolak detail_state
  const s = await ingestJobs(db.client, [dexa, analyst])  // simpan
  assert.equal(s.inserted, 2)  // harapan: 2 tersimpan
  assert.equal(s.failed, 0)  // harapan: 0 gagal
  assert.ok(db.rows.every((r) => !('detail_state' in r)))  // harapan: kolom tidak ditulis
  // Percobaan pertama gagal; baris kedua langsung tanpa kolom (bendera diingat dalam satu pemanggilan).
  assert.equal(db.attempts(), 3)  // harapan: 3 percobaan (1 gagal, lalu 2 berhasil tanpa kolom)
  assert.equal(db.rows[0].title, 'Software Quality Assurance Engineer')  // harapan: data lain tetap benar
})

// Perilaku: sisipan tetap berhasil walau empat kelompok kolom opsional belum tersedia.
test('sisipan tetap berhasil ketika keempat kelompok kolom opsional belum tersedia', async () => {
  const missingColumns = ['detail_state', 'match_score', 'requirements', 'from_ats']  // empat kolom yang dianggap belum ada
  const db = fakeDb({ missingColumns })  // DB palsu
  const summary = await ingestJobs(db.client, [dexa, analyst])  // simpan
  assert.equal(summary.inserted, 2)  // harapan: 2 tersimpan
  assert.equal(summary.failed, 0)  // harapan: 0 gagal
  assert.equal(db.attempts(), 6)  // harapan: 6 percobaan
  assert.ok(db.rows.every((row) => missingColumns.every((column) => !(column in row))))  // harapan: tak ada kolom opsional yang tertulis
})
