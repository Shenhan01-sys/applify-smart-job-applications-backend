// Tes unit + integrasi ringan untuk mcp/shared/utils.ts (splitLocations, matchesLocation), job-ranking.service.ts, dan job-aggregation.service.ts: lokasi pencarian berisi beberapa kota.
// Jenis: unit murni; satu tes memakai papan lowongan palsu lewat mcpRegistry. Jalankan: npx tsx --test tests/location-multi-place.test.ts
// Padanan Laravel: tes helper pemecah string + filter koleksi, dengan data provider banyak kota.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { matchesLocation, splitLocations } from '../mcp/shared/utils.ts'  // pemecah daftar lokasi dan pencocok lokasi lowongan
import { rankJobC1 } from '../services/job-ranking.service.ts'  // pemeringkat lowongan
import { mcpRegistry } from '../services/mcp-registry.ts'  // daftar klien papan lowongan
import { aggregateJobs } from '../services/job-aggregation.service.ts'  // penggabung hasil dari banyak papan
import { BaseMCPClient, type JobPosting, type MCPResponse } from '../mcp/shared/types.ts'  // kelas dasar klien papan dan tipe data lowongan

/**
 * Lokasi pengguna berisi beberapa tempat ("Yogyakarta, Jakarta, Medan, Siantar, Bagan Siapi api") sebelumnya
 * diperlakukan sebagai SATU string sehingga tidak ada lowongan yang cocok. Data uji sintetis.
 */

const USER_LOCATION = 'Yogyakarta, Jakarta, Medan, Siantar, Bagan Siapi api'  // lokasi pengguna: lima tempat dipisah koma

// Perilaku: pisah koma, titik koma, garis miring, garis tegak, baris baru; normalisasi huruf kecil dan buang duplikat.
test('splitLocations: pisah koma, titik koma, garis miring, garis tegak, baris baru; normalisasi dan tanpa duplikat', () => {
  assert.deepEqual(splitLocations(USER_LOCATION), ['yogyakarta', 'jakarta', 'medan', 'siantar', 'bagan siapi api'])  // lima tempat dari satu string
  assert.deepEqual(splitLocations('Jakarta; Bandung / Surabaya | Medan\nBali'), ['jakarta', 'bandung', 'surabaya', 'medan', 'bali'])  // berbagai pemisah
  assert.deepEqual(splitLocations('Jakarta, jakarta,  JAKARTA '), ['jakarta'])  // duplikat digabung
  assert.deepEqual(splitLocations(' , ; '), [])  // hanya pemisah: kosong
  assert.deepEqual(splitLocations(undefined), [])  // undefined: kosong
  assert.deepEqual(splitLocations('Jakarta Selatan'), ['jakarta selatan']) // satu tempat tetap satu
})

// Perilaku: "Jakarta, Indonesia" berarti Jakarta di Indonesia (negara dibuang), tetapi negara tunggal tetap dipertahankan.
test('splitLocations: "Jakarta, Indonesia" berarti Jakarta di Indonesia (negara dibuang), tetapi negara tetap bila tanpa kota Indonesia', () => {
  assert.deepEqual(splitLocations('Jakarta, Indonesia'), ['jakarta'])  // negara dibuang
  assert.deepEqual(splitLocations('Yogyakarta, Jakarta, Indonesia'), ['yogyakarta', 'jakarta'])  // negara di akhir dibuang
  assert.deepEqual(splitLocations('Indonesia, Singapore'), ['indonesia', 'singapore'])  // "Indonesia" di awal dipertahankan karena ada negara lain
  assert.deepEqual(splitLocations('Indonesia'), ['indonesia'])  // negara tunggal dipertahankan
})

// Perilaku: lowongan lolos bila cocok SALAH SATU kota pengguna.
test('matchesLocation: lowongan lolos bila cocok SALAH SATU kota pengguna', () => {
  const ok: string[] = [  // daftar lokasi lowongan yang harus lolos
    'Yogyakarta, DI Yogyakarta',
    'Sleman, DIY', // alias Yogyakarta
    'Jakarta Selatan, DKI Jakarta',
    'Medan, Sumatera Utara',
    'Siantar, Sumatera Utara', // tidak ada di alias: cocok sebagai kata
    'Bagan Siapi api, Riau',
    'Jakarta, Indonesia, Remote',
  ]
  for (const loc of ok) assert.equal(matchesLocation(loc, USER_LOCATION), true, loc)  // semua harus true

  const no: string[] = ['Surabaya, Jawa Timur', 'Bandung', 'Singapore', 'Kuala Lumpur, Malaysia', 'Remote', 'United States', 'Singapore, Indonesia Office']  // lokasi yang tidak cocok
  for (const loc of no) assert.equal(matchesLocation(loc, USER_LOCATION), false, loc)  // semua harus false
})

// Perilaku: lokasi tingkat negara ("Indonesia", "Remote, Indonesia") lolos bila pengguna menyebut kota di Indonesia.
test('matchesLocation: lokasi tingkat negara ("Indonesia", "Remote, Indonesia") lolos bila pengguna menyebut beberapa tempat dan ada kota Indonesia', () => {
  for (const loc of ['Indonesia', 'Remote, Indonesia', 'Indonesia (Remote)', 'Indonesia - Hybrid', 'Indonesia, Remote']) {  // variasi lokasi tingkat negara
    assert.equal(matchesLocation(loc, USER_LOCATION), true, loc)  // harus true
  }
  // Hanya negara: lowongan "Singapore" atau "Indonesia" + kota lain bukan tingkat negara.
  assert.equal(matchesLocation('Singapore', USER_LOCATION), false)  // Singapore tidak lolos
  assert.equal(matchesLocation('Surabaya, Indonesia', USER_LOCATION), false)  // Surabaya tidak ada di daftar pengguna
  // Pengguna yang daftar tempatnya bukan kota Indonesia tidak ikut menerima lowongan "Indonesia".
  assert.equal(matchesLocation('Indonesia', 'Singapore, Kuala Lumpur'), false)  // pengguna di luar Indonesia: lokasi negara Indonesia tidak lolos
  assert.equal(matchesLocation('Singapore', 'Singapore, Kuala Lumpur'), true)  // Singapore lolos
})

// Perilaku: satu tempat dan "Indonesia" berperilaku seperti sebelumnya.
test('matchesLocation: satu tempat dan "Indonesia" berperilaku seperti sebelumnya', () => {
  assert.equal(matchesLocation('Jakarta Selatan, DKI Jakarta', 'Jakarta'), true)  // kota dalam provinsi cocok
  assert.equal(matchesLocation('Bandung', 'Jakarta'), false)  // kota lain tidak
  // Satu kota: lowongan tingkat negara tetap tidak lolos (perilaku lama dipertahankan).
  assert.equal(matchesLocation('Indonesia', 'Jakarta'), false)  // lokasi negara tidak cocok dengan kota tunggal
  assert.equal(matchesLocation('Remote, Indonesia', 'Jakarta'), false)
  // Dan tidak melebar: "Jakarta, Indonesia" berarti satu kota.
  assert.equal(matchesLocation('Jakarta Selatan', 'Jakarta, Indonesia'), true)  // "Jakarta, Indonesia" setara dengan Jakarta
  assert.equal(matchesLocation('Bandung', 'Jakarta, Indonesia'), false)
  assert.equal(matchesLocation('Indonesia', 'Jakarta, Indonesia'), false)  // "Indonesia" saja tidak cocok dengan pengguna di Jakarta
  // "Indonesia" sendiri mencakup kota-kota Indonesia dan lowongan tingkat negara.
  assert.equal(matchesLocation('Indonesia', 'Indonesia'), true)  // pengguna hanya "Indonesia"
  assert.equal(matchesLocation('Medan', 'Indonesia'), true)  // kota Indonesia lolos
  assert.equal(matchesLocation('Singapore', 'Indonesia'), false)  // luar negeri tidak
  // Kosong atau hanya tanda baca = tanpa filter.
  assert.equal(matchesLocation('Singapore', ' , ; '), true)  // kueri kosong: lolos
  assert.equal(matchesLocation('Singapore', undefined), true)  // undefined: lolos
})

// Perilaku: "Remote" lolos hanya bila salah satu tempat pengguna menyebut remote; singkatan kota ikut dikenali.
test('matchesLocation: "Remote" lolos hanya bila salah satu tempat menyebut remote; singkatan kota dalam daftar tetap bekerja', () => {
  assert.equal(matchesLocation('Remote', 'Jakarta, Medan'), false)  // tidak menyebut remote: tidak lolos
  assert.equal(matchesLocation('Remote', 'Jakarta, Remote'), true)  // menyebut remote: lolos
  assert.equal(matchesLocation('Jakarta Selatan', 'Bandung, jaksel'), true)  // singkatan jaksel cocok dengan Jakarta Selatan
  assert.equal(matchesLocation('Surabaya', 'jaksel, jakpus'), false)  // jaksel dan jakpus tidak cocok dengan Surabaya
  for (const q of ['constructor', 'toString', '__proto__']) assert.equal(matchesLocation('Jakarta', `${q}, hasOwnProperty`), false, q)  // nama properti bawaan Object tidak membuat error
})

// Perilaku: daftar kota pengguna tidak membuat lowongan di salah satu kotanya terhitung "di luar target" pada peringkat.
test('rankJobC1: daftar kota pengguna tidak dihitung "di luar target" untuk lowongan di salah satu kotanya', () => {
  const job = { id: 'm1', title: 'Backend Engineer', company: 'Acme', location: 'Medan, Sumatera Utara', description: 'Node.js', url: 'https://example.test/m1' }  // lowongan di Medan
  const r = rankJobC1(job, { keywords: 'backend engineer', location: USER_LOCATION, nowMs: Date.parse('2026-11-24T12:00:00Z') })  // peringkat dengan daftar lokasi pengguna
  assert.equal(r.breakdown.locationFactor, 1)  // faktor lokasi 1 (penuh)
  const out = rankJobC1({ ...job, location: 'Singapore' }, { keywords: 'backend engineer', location: USER_LOCATION, nowMs: Date.parse('2026-11-24T12:00:00Z') })  // lowongan di Singapore
  assert.equal(out.breakdown.locationFactor, 0.55)  // faktor lokasi dipotong 0,55
})

// Papan palsu: mengembalikan enam lowongan dengan lokasi berbeda untuk menguji penyaringan.
class CityBoard extends BaseMCPClient {
  name = 'cityboard'  // nama klien
  baseUrl = 'https://city.board'  // alamat dasar palsu
  displayName = 'City Board'  // nama tampilan
  kind = 'board' as const  // jenis papan lowongan
  async searchJobs(): Promise<MCPResponse> {  // pencarian palsu
    const mk = (id: string, location: string): JobPosting => ({  // pembuat satu lowongan fiktif
      id,
      title: 'Data Analyst',
      company: 'PT Uji',
      location,
      description: 'Data Analyst — PT Uji',
      url: `https://example.test/city/${id}`,
    })
    return {
      success: true,
      data: {
        jobs: [
          mk('sleman', 'Sleman, DIY'),  // Sleman (alias Yogyakarta): lolos
          mk('jkt', 'Jakarta Selatan, Indonesia'),  // Jakarta Selatan: lolos
          mk('country', 'Indonesia'),  // lokasi tingkat negara: lolos
          mk('sg', 'Singapore'),  // Singapore: tidak lolos
          mk('sby', 'Surabaya, Jawa Timur'),  // Surabaya: tidak lolos
          mk('medan', 'Medan'),  // Medan: lolos
        ],
      },
    }
  }
  async getJobDetails(): Promise<MCPResponse> {  // detail lowongan tidak dipakai di tes ini
    return { success: false, error: 'n/a' }
  }
}
mcpRegistry.register('cityboard', new CityBoard())  // daftarkan papan palsu

// Perilaku: lokasi beberapa kota menyaring per kota, bukan sebagai satu string.
test('aggregateJobs: lokasi beberapa kota menyaring per kota, bukan sebagai satu string', async () => {
  const r = await aggregateJobs({ keywords: 'data analyst', location: USER_LOCATION, platforms: ['cityboard'] })  // gabungkan hasil dari papan palsu dengan lokasi pengguna
  assert.deepEqual(r.jobs.map((j) => j.id).sort(), ['country', 'jkt', 'medan', 'sleman'])  // empat lowongan yang lolos
  assert.equal(r.stats[0].fetched, 6)  // enam lowongan diambil dari papan
  assert.equal(r.stats[0].afterFilter, 4)  // empat tersisa setelah filter lokasi
})
