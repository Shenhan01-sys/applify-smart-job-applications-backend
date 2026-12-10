// Tes integrasi ringan untuk services/automation.service.ts (searchJobs) dan api/routes/automation.ts: petunjuk pelonggaran (hints) pada hasil pencarian.
// Jenis: AutomationService asli + FakeDb + papan palsu (QaBoard); satu tes lewat Fastify app.inject. Jalankan: npx tsx --test tests/search-hints-service-g6.test.ts
// Latar: bila lowongan cocok tetapi tersaring lokasi, pengguna diberi petunjuk (hint) bukan hasil kosong tanpa penjelasan.
// Padanan Laravel: feature test pada service pencarian + route test JSON, dengan Http::fake untuk papan lowongan.
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import Fastify from 'fastify'  // Fastify: kerangka HTTP backend
import { automationRoutes } from '../api/routes/automation.js'  // plugin rute automation
import { makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // database palsu khusus ekstensi dan ID pengguna tetap
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu umum di memori
import { AutomationService } from '../services/automation.service.ts'  // layanan pencarian lowongan yang diuji
import { mcpRegistry } from '../services/mcp-registry.ts'  // daftar klien papan lowongan
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'  // kelas dasar klien papan dan tipe data lowongan

/**
 * REQ-071 gelombang 2 pada lapisan layanan: petunjuk pelonggaran (hints) ikut hasil dan dicatat di log scan, dan kata kunci
 * cadangan dari profil dibersihkan (UAT-003). Judul dan lokasi di bawah adalah teks nyata dari tabel jobs (4 Des 2026).
 */

// Pembantu: bangun satu lowongan fiktif dengan judul dan lokasi tertentu (teks nyata dari tabel jobs).
const post = (id: string, title: string, location: string): JobPosting => ({
  id,
  title,
  company: `PT ${id}`,
  location,
  description: '',
  url: `https://example.test/g6svc/${id}`,
})

// Papan palsu: mencatat kata kunci yang diterima dan mengembalikan lima lowongan (empat QA, satu retail).
class QaBoard extends BaseMCPClient {
  name = 'g6svc'
  baseUrl = 'https://g6svc.board'
  displayName = 'G6 Service Board'
  kind = 'board' as const
  seenKeywords: Array<string | undefined> = []  // kata kunci yang diterima dari layanan
  async searchJobs(p: { keywords?: string }): Promise<MCPResponse> {
    this.seenKeywords.push(p.keywords)  // catat kata kunci
    return {
      success: true,
      data: {
        jobs: [
          post('stripe', 'Software Quality Assurance Engineer', 'Taipei,Taiwan'),  // QA di Taiwan: asing
          post('bybit', 'Test Engineer', 'Hong Kong SAR; Kuala Lumpur, Malaysia'),  // Test Engineer di Hong Kong dan Malaysia: asing
          post('coinbase', 'Senior Software Engineer, Mobile QA', 'Remote - USA'),  // QA remote khusus USA: asing
          post('kredivo', 'QA Engineer (SDE 2) - Merchant', 'Jakarta, ID, Indonesia'),  // QA di Jakarta: lokal
          post('retail', 'Retail Specialist', 'Jakarta, Indonesia'),  // Retail Specialist: bukan QA
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {  // detail lowongan tidak dipakai di tes ini
    return { success: false, error: 'n/a' }
  }
}
const board = new QaBoard()  // satu papan dipakai bersama semua test
mcpRegistry.register('g6svc', board)  // daftarkan papan palsu

// Pembantu: jalankan pencarian untuk papan palsu tanpa menyimpan ke database.
const search = (db: FakeDb, over: Record<string, unknown> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['g6svc'], persist: false, ...over })
// Pembantu: ambil baris log pemindaian.
const scanLog = (db: FakeDb) => db.rows('application_logs').find((r) => r.action === 'scan')!

// Perilaku: kata kunci "QA Engineer" dengan kota Jakarta: lowongan QA asing menjadi petunjuk, bukan hilang diam-diam.
test('kata kunci ketikan "QA Engineer" dengan kota Jakarta: lowongan QA asing menjadi petunjuk, bukan hilang tanpa penjelasan', async () => {
  const db = new FakeDb({})
  const res = await search(db, { keywords: 'QA Engineer', location: 'Jakarta' })  // cari QA Engineer di Jakarta
  assert.deepEqual(res.jobs.map((j) => j.id), ['kredivo'], 'Retail Specialist tidak ikut: judulnya tidak memuat QA')  // hanya lowongan Jakarta yang tampil; Retail tidak cocok kata kunci
  assert.equal(res.hints.length, 1)  // satu petunjuk
  assert.equal(res.hints[0].code, 'location_filtered')  // kode petunjuk location_filtered
  assert.equal(res.hints[0].count, 3)  // tiga lowongan tersaring lokasi
  assert.match(res.hints[0].message, /3 lowongan cocok dengan kata kunci/)  // pesan menyebut jumlah yang cocok
  assert.match(res.hints[0].message, /Tambahkan Remote \(mis\. "Jakarta, Remote"\)/)  // pesan menyarankan menambah Remote
  assert.deepEqual(scanLog(db).details.hints, ['location_filtered'])  // log pemindaian mencatat kode petunjuk
})

// Perilaku: hasil nol karena lokasi: petunjuk dihitung ulang sesudah blacklist; "any" tidak menghasilkan petunjuk.
test('hasil nol karena lokasi: petunjuk dihitung ulang sesudah blacklist, dan "any" tidak menghasilkan petunjuk', async () => {
  const db = new FakeDb({ user_automation_settings: [{ user_id: 'u1', blacklist_companies: ['pt kredivo'] }] })  // perusahaan Kredivo di daftar hitam pengguna
  const res = await search(db, { keywords: 'QA Engineer', location: 'Jakarta' })
  assert.equal(res.total, 0)  // hasil nol
  assert.equal(res.hints[0].code, 'location_filtered')  // tetap ada petunjuk lokasi

  const any = await search(new FakeDb({}), { keywords: 'QA Engineer', location: 'any' })  // lokasi "any"
  assert.deepEqual(any.hints, [])  // tanpa petunjuk
  assert.equal(any.jobs[0].id, 'kredivo', 'yang bisa diambil dari Indonesia di atas lowongan asing walau semuanya cocok kata kunci')  // yang bisa diambil dari Indonesia diurutkan di atas lowongan asing
  assert.equal(any.jobs[0].location_eligible, true)  // lowongan lokal ditandai eligible
})

// Perilaku: kata kunci kosong: kueri cadangan dari profil memakai jabatan dan teknologi, tanpa kemampuan umum atau tanda kurung rusak.
test('kata kunci kosong: kueri cadangan dari profil memakai jabatan dan teknologi, tanpa kemampuan umum atau hiasan tingkat', async () => {
  const db = new FakeDb({
    profiles: [{ id: 'u1', current_title: 'Data Analyst' }],  // jabatan profil
    user_skills: [  // skill yang sengaja berisi noise (kurung tak seimbang, kata umum)
      { user_id: 'u1', name: 'Pivot Table)', proficiency_level: 3 },
      { user_id: 'u1', name: 'SQL Dasar', proficiency_level: 3 },
      { user_id: 'u1', name: 'Public speaking', proficiency_level: 5 },
      { user_id: 'u1', name: 'Microsoft Excel (Chart', proficiency_level: 3 },
    ],
  })
  await search(db, { location: 'any' })  // cari tanpa kata kunci
  const log = scanLog(db)
  assert.equal(log.details.keywords, 'Data Analyst SQL Microsoft Excel Pivot Table')  // kueri cadangan: jabatan + skill teknis yang sudah dibersihkan
  assert.equal(log.details.keywords_source, 'profile')  // sumber kata kunci: profil
})

// Perilaku: rute POST /api/automation/search meneruskan hints ke klien; daftar kosong bila layanan lama tidak menyertakan.
test('POST /api/automation/search meneruskan hints ke klien (daftar kosong bila layanan lama tidak menyertakannya)', async () => {
  const hint = { code: 'location_filtered', count: 9, samples: ['Hong Kong'], message: '9 lowongan cocok dengan kata kunci ditemukan, tetapi tidak di lokasi "Indonesia".' }  // petunjuk contoh
  const run = async (extra: Record<string, unknown>) => {  // pembantu: panggil rute dengan layanan palsu
    const app = Fastify()
    app.addHook('preHandler', async (req) => {  // pengait yang menaruh pengguna palsu di request
      ;(req as any).user = { id: USER_ID }
    })
    const service = {  // layanan palsu yang mengembalikan hasil kosong plus tambahan dari parameter
      searchJobs: async () => ({ jobs: [], total: 0, stats: [], ingest: null, query: { keywords: 'QA', location: 'Indonesia', platforms: [] }, durationMs: 1, ...extra }),
    }
    await app.register(automationRoutes, { prefix: '/api/automation', db: makeExtensionTestDb().db, service })  // daftarkan rute dengan database dan layanan palsu
    return (await app.inject({ method: 'POST', url: '/api/automation/search', payload: { keywords: 'QA' } })).json()
  }
  assert.deepEqual((await run({ hints: [hint] })).hints, [hint])  // hints ikut dikirim
  assert.deepEqual((await run({})).hints, [])  // tanpa hints: daftar kosong
})
