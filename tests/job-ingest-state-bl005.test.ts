// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-ingest-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ingestJobs, initialDetailState } from '../services/job-ingest.service.ts'
import type { RankedJob } from '../services/job-aggregation.service.ts'
import { normalizeDeallsJob } from '../mcp/dealls/index.ts'
import { searchDocs } from './helpers/deallsBl005.ts'

/**
 * BL-005: baris baru dari hasil pencarian diberi penanda jobs.detail_state. Masukannya hasil normalizeDeallsJob dari jawaban API Dealls
 * ASLI (4 Des 2026), jadi bentuknya sama dengan yang disimpan production. Kolom detail_state belum ada di production sebelum migrasi:
 * penyimpanan harus tetap berhasil tanpa kolom itu.
 */

const ranked = (doc: any): RankedJob => ({ ...normalizeDeallsJob(doc)!, relevance: 50, match_score: 50, matchedKeywords: [], matchedSkills: [] })
const [dexa, analyst] = searchDocs.map(ranked)

function fakeDb(opts: { missingColumns?: string[] } = {}) {
  const rows: any[] = []
  let attempts = 0
  const client = {
    from(table: string) {
      assert.equal(table, 'jobs')
      return {
        select: () => ({ eq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
        async insert(row: any) {
          attempts++
          const missing = opts.missingColumns?.find((column) => column in row)
          if (missing) {
            return { error: { code: 'PGRST204', message: "Could not find the '" + missing + "' column of 'jobs' in the schema cache" } }
          }
          rows.push(row)
          return { error: null }
        },
      }
    },
  }
  return { client: client as any, rows, attempts: () => attempts }
}

test('data nyata: Dexa (satu tag skill) dan BitHealth (tanpa skill) tersimpan ringkasan, jadi pending', async () => {
  assert.equal(dexa.title, 'Software Quality Assurance Engineer')
  assert.deepEqual(dexa.skills, ['QA Automation'])
  assert.equal(analyst.skills, undefined)
  assert.equal(initialDetailState(dexa), 'pending')
  assert.equal(initialDetailState(analyst), 'pending')

  const db = fakeDb()
  const s = await ingestJobs(db.client, [dexa, analyst])
  assert.equal(s.inserted, 2)
  assert.deepEqual(db.rows.map((r) => r.detail_state), ['pending', 'pending'])
  assert.equal(db.rows[0].description, 'Software Quality Assurance Engineer — Dexa Group (Tangerang Selatan)')
  assert.deepEqual(db.rows[0].requirements, ['QA Automation'])
  assert.ok(!('requirements' in db.rows[1]), 'BL-022: tanpa tag di pencarian, requirements tidak terisi sama sekali')
})

test('lowongan yang sudah lengkap sejak pencarian ditandai complete; sumber yang detailnya tidak diambil server tanpa penanda', () => {
  const long = 'Tanggung jawab dan kualifikasi lengkap. '.repeat(20)
  assert.equal(initialDetailState({ ...dexa, description: long, requirements: ['Menguasai SQL dan Python untuk analisis data', 'Pengalaman minimal 2 tahun sebagai analis'] }), 'complete')
  // Deskripsi panjang tetapi syarat hanya tag: masih pending (syaratnya belum nyata).
  assert.equal(initialDetailState({ ...dexa, description: long }), 'pending')
  for (const platform of ['greenhouse', 'lever', 'glints', 'kalibrr', 'linkedin']) assert.equal(initialDetailState({ ...dexa, platform }), null, platform)
  assert.equal(initialDetailState({ ...dexa, platform: 'jobstreet' }), 'pending')
})

test('skema production sebelum migrasi (kolom detail_state belum ada): sisipan diulang tanpa kolom itu dan tetap berhasil', async () => {
  const db = fakeDb({ missingColumns: ['detail_state'] })
  const s = await ingestJobs(db.client, [dexa, analyst])
  assert.equal(s.inserted, 2)
  assert.equal(s.failed, 0)
  assert.ok(db.rows.every((r) => !('detail_state' in r)))
  // Percobaan pertama gagal; baris kedua langsung tanpa kolom (bendera diingat dalam satu pemanggilan).
  assert.equal(db.attempts(), 3)
  assert.equal(db.rows[0].title, 'Software Quality Assurance Engineer')
})

test('sisipan tetap berhasil ketika keempat kelompok kolom opsional belum tersedia', async () => {
  const missingColumns = ['detail_state', 'match_score', 'requirements', 'from_ats']
  const db = fakeDb({ missingColumns })
  const summary = await ingestJobs(db.client, [dexa, analyst])
  assert.equal(summary.inserted, 2)
  assert.equal(summary.failed, 0)
  assert.equal(db.attempts(), 6)
  assert.ok(db.rows.every((row) => missingColumns.every((column) => !(column in row))))
})
