// Tes integrasi ringan untuk services/automation.service.ts (searchJobs): urutan penentuan lokasi pencarian lowongan.
// Jenis: AutomationService asli + FakeDb + papan lowongan palsu (LocBoard) yang didaftarkan ke mcpRegistry. Jalankan: npx tsx --test tests/location-default-service.test.ts
// Padanan Laravel: feature test pada service pencarian dengan database sqlite memori dan klien HTTP palsu (Http::fake).
import { test } from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
import { AutomationService } from '../services/automation.service.ts'  // layanan pencarian lowongan yang diuji
import { mcpRegistry } from '../services/mcp-registry.ts'  // daftar klien papan lowongan (diisi papan palsu)
import { BaseMCPClient, type JobPosting, type MCPResponse, type SearchParams } from '../mcp/shared/types.ts'  // kelas dasar klien papan dan tipe data lowongan
import { DEFAULT_SEARCH_LOCATION } from '../mcp/shared/utils.ts'  // lokasi bawaan "Indonesia, Remote"

/**
 * UAT-040: kolom kota "(opsional)" yang dikosongkan tidak boleh diam-diam berarti "Indonesia saja". Urutan lokasi:
 * isian permintaan, lalu Pengaturan Agen (search_location), lalu bawaan "Indonesia, Remote". Isian kosong atau spasi dianggap
 * tidak diisi. "any" berarti tanpa filter. Alasan keputusan ada di mcp/__tests__/location-default-remote.test.ts.
 */
// Pembantu: bangun satu lowongan fiktif dengan lokasi tertentu.

const post = (id: string, location: string): JobPosting => ({  // lowongan fiktif dengan id dan lokasi dari parameter
  id,
  title: 'Software Engineer',
  company: `PT ${id}`,
  location,
  description: `Software Engineer ${id}`,
  url: `https://example.test/loc/${id}`,
})

// Papan palsu: mencatat lokasi yang diterima dan mengembalikan tujuh lowongan dengan lokasi berbeda-beda.
class LocBoard extends BaseMCPClient {
  name = 'locboard'  // nama klien papan palsu
  baseUrl = 'https://loc.board'
  displayName = 'Loc Board'
  kind = 'board' as const  // jenis papan lowongan (bukan ATS)
  seenLocations: Array<string | undefined> = []  // lokasi yang diterima dari layanan
  async searchJobs(p: SearchParams): Promise<MCPResponse> {  // dipanggil layanan saat pencarian
    this.seenLocations.push(p.location)  // catat lokasi yang diminta
    return {
      success: true,
      data: {
        jobs: [
          post('jkt', 'Jakarta, Indonesia'),  // Jakarta dan Bandung: Indonesia
          post('bdg', 'Bandung, Indonesia'),  // lowongan Bandung
          post('rem', 'Remote'),  // Remote umum dan APAC remote: remote terbuka
          post('apac', 'APAC - Remote'),  // remote kawasan APAC
          post('us', 'Remote - US East Coast'),  // remote terbatas ke Amerika: harus tersaring
          post('us2', 'United States (Remote)'),  // remote khusus Amerika Serikat (varian kedua)
          post('sg', 'Singapore'),  // Singapura: bukan Indonesia
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {  // detail lowongan tidak dipakai di tes ini
    return { success: false, error: 'n/a' }  // gagal karena detail tidak dipakai
  }
}
const board = new LocBoard()  // satu papan dipakai bersama semua test
mcpRegistry.register('locboard', board)  // daftarkan papan palsu dengan nama locboard

// Pembantu: jalankan pencarian untuk papan palsu dengan opsi tambahan (mis. location).
const search = (db: FakeDb, over: Record<string, unknown> = {}) =>
  new AutomationService(db as any).searchJobs({ userId: 'u1', platforms: ['locboard'], keywords: 'software engineer', persist: false, ...over })  // jalankan layanan asli dengan database palsu
// Pembantu: urutkan id hasil agar perbandingan stabil.
const ids = (res: { jobs: Array<{ id: string }> }) => res.jobs.map((j) => j.id).sort()
// Pembantu: ambil baris log pemindaian dari database palsu.
const scanLog = (db: FakeDb) => db.rows('application_logs').find((r) => r.action === 'scan')!

// Perilaku: lokasi kosong dan Pengaturan Agen kosong: Indonesia dan remote terbuka (bawaan), bukan hanya "Indonesia".
test('lokasi kosong dan Pengaturan Agen kosong: Indonesia dan remote terbuka, bukan "Indonesia" saja dan bukan semua', async () => {
  const db = new FakeDb({})  // database kosong: tanpa pengaturan
  const res = await search(db)  // jalankan pencarian tanpa lokasi
  assert.deepEqual(ids(res), ['apac', 'bdg', 'jkt', 'rem'])  // empat lowongan yang lolos
  assert.equal(res.query.location, DEFAULT_SEARCH_LOCATION)  // lokasi query = bawaan
  assert.equal(scanLog(db).details.location, DEFAULT_SEARCH_LOCATION)  // log menyimpan lokasi bawaan
  assert.equal(scanLog(db).details.location_source, 'default')  // sumber lokasi default
  // Sumber portal menerima "Indonesia" sebagai parameter pencarian, bukan daftar "Indonesia, Remote".
  assert.equal(board.seenLocations.at(-1), 'Indonesia')  // papan menerima kata "Indonesia"
})

// Perilaku: isian kosong atau hanya spasi dianggap tidak diisi.
test('isian kosong atau spasi dianggap tidak diisi (dulu string kosong berarti tanpa filter di satu jalur)', async () => {
  for (const blank of ['', '   ']) {  // dua bentuk kosong
    const db = new FakeDb({})
    const res = await search(db, { location: blank })  // cari dengan lokasi kosong atau spasi
    assert.deepEqual(ids(res), ['apac', 'bdg', 'jkt', 'rem'], JSON.stringify(blank))
    assert.equal(scanLog(db).details.location_source, 'default')  // sumber tetap default
  }
})

// Perilaku: Pengaturan Agen dipakai bila isian kosong; isian permintaan menang atas Pengaturan Agen.
test('Pengaturan Agen dipakai bila isian kosong, dan isian permintaan menang atas Pengaturan Agen', async () => {
  const settings = [{ user_id: 'u1', search_location: 'Bandung' }]  // pengaturan tersimpan: Bandung
  const fromSettings = new FakeDb({ user_automation_settings: settings })  // database dengan pengaturan lokasi Bandung
  const a = await search(fromSettings)  // cari tanpa isian lokasi
  assert.deepEqual(ids(a), ['bdg'])  // hanya Bandung lolos
  assert.equal(scanLog(fromSettings).details.location, 'Bandung')  // log mencatat Bandung
  assert.equal(scanLog(fromSettings).details.location_source, 'settings')  // sumber settings

  const blankRequest = new FakeDb({ user_automation_settings: settings })  // isian spasi, pengaturan Bandung
  assert.deepEqual(ids(await search(blankRequest, { location: '  ' })), ['bdg'])  // isian spasi tetap memakai pengaturan

  const request = new FakeDb({ user_automation_settings: settings })  // permintaan dengan lokasi sendiri
  const b = await search(request, { location: 'Jakarta' })  // isian Jakarta menang atas pengaturan
  assert.deepEqual(ids(b), ['jkt'])  // hanya Jakarta lolos
  assert.equal(scanLog(request).details.location_source, 'request')  // sumber request

  const blankSetting = new FakeDb({ user_automation_settings: [{ user_id: 'u1', search_location: '   ' }] })  // pengaturan berisi spasi: dianggap kosong
  assert.deepEqual(ids(await search(blankSetting)), ['apac', 'bdg', 'jkt', 'rem'])  // pengaturan spasi: bawaan
})

// Perilaku: "any" = tanpa filter, "Remote" hanya remote terbuka, daftar dengan "atau" bekerja.
test('"any" tanpa filter, "Remote" hanya remote terbuka, daftar dengan penghubung "atau" bekerja', async () => {
  const any = await search(new FakeDb({}), { location: 'any' })  // cari dengan lokasi any
  assert.equal(any.total, 7)  // semua tujuh lowongan
  assert.equal(any.query.location, 'any')  // lokasi tercatat any
  assert.deepEqual(ids(await search(new FakeDb({}), { location: 'Remote' })), ['apac', 'rem'])  // hanya dua remote terbuka
  assert.deepEqual(ids(await search(new FakeDb({}), { location: 'Singapore atau Remote' })), ['apac', 'rem', 'sg'])  // Singapura atau Remote
  // "any" dari Pengaturan Agen juga berarti tanpa filter
  assert.equal((await search(new FakeDb({ user_automation_settings: [{ user_id: 'u1', search_location: 'any' }] }))).total, 7)
})
