// Tes unit untuk mcp/shared/utils.ts (matchesLocation) dan services/job-ranking.service.ts (rankJobC1): alias kota Indonesia.
// Jenis: unit murni, data sintetis. Jalankan: npx tsx --test tests/location-aliases.test.ts
// Padanan Laravel: tes helper pencarian lokasi (LIKE + tabel sinonim) dengan data provider.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { matchesLocation } from '../mcp/shared/utils.ts'  // pencocok lokasi lowongan dengan kata kunci lokasi pengguna
import { rankJobC1 } from '../services/job-ranking.service.ts'  // pemeringkat lowongan (skor kecocokan)

/**
 * Audit 47.3 P1-08: singkatan kota Indonesia yang diketik pengguna harus cocok dengan lokasi lowongan,
 * selaras dengan LOCATION_ALIAS_GROUPS di frontend. Data uji sintetis.
 */

// Perilaku: singkatan kota (jogja, jaksel, sby, solo, ...) cocok dengan nama lengkap di lokasi lowongan.
test('singkatan kota cocok dengan nama lengkap di lokasi lowongan', () => {
  // Fixture: pasangan [lokasi lowongan, singkatan yang diketik pengguna].
  const cases: Array<[string, string]> = [
    ['Yogyakarta, DI Yogyakarta', 'jogja'],
    ['Sleman, DIY', 'diy'],
    ['Jakarta Selatan', 'jaksel'],
    ['Jakarta Pusat, DKI Jakarta', 'jakpus'],
    ['Jakarta Barat', 'jakbar'],
    ['Jakarta Timur', 'jaktim'],
    ['Jakarta Utara', 'jakut'],
    ['South Jakarta', 'jaksel'],
    ['Surabaya, Jawa Timur', 'sby'],
    ['Bandung', 'bdg'],
    ['Semarang, Jawa Tengah', 'smg'],
    ['Surakarta, Jawa Tengah', 'solo'],
    ['Solo', 'surakarta'],
  ]
  for (const [loc, wanted] of cases) assert.equal(matchesLocation(loc, wanted), true, `${loc} <- ${wanted}`)  // setiap pasangan harus cocok (true)
})

// Perilaku: alias dua arah; lokasi lowongan yang menulis singkatan juga cocok dengan nama lengkap.
test('alias berlaku dua arah untuk singkatan dan lokasi lowongan yang menulis singkatan', () => {
  assert.equal(matchesLocation('Jaksel', 'jakarta selatan'), true)  // Jaksel cocok dengan jakarta selatan
  assert.equal(matchesLocation('Jaksel', 'Jakarta'), true)  // Jaksel cocok dengan Jakarta
  assert.equal(matchesLocation('Sby', 'surabaya'), true)  // Sby cocok dengan surabaya
})

// Perilaku: jabodetabek mencakup lima kota, tetapi tidak berlaku sebaliknya.
test('jabodetabek mencakup lima kota tetapi tidak berlaku sebaliknya', () => {
  for (const city of ['Jakarta Selatan', 'Bogor', 'Depok, Jawa Barat', 'Tangerang Selatan, Banten', 'Bekasi']) {  // empat kota anggota yang diuji satu per satu
    assert.equal(matchesLocation(city, 'Jabodetabek'), true, city)  // kota anggota Jabodetabek cocok
  }
  assert.equal(matchesLocation('Bandung', 'jabodetabek'), false)  // Bandung bukan Jabodetabek
  assert.equal(matchesLocation('Jakarta', 'bogor'), false)  // Jakarta tidak cocok dengan "bogor"
})

// Perilaku: alias tidak melebar ke kota lain; kueri kosong atau undefined tetap lolos.
test('alias tidak melebar ke kota lain dan kueri kosong tetap lolos', () => {
  assert.equal(matchesLocation('Surabaya', 'jaksel'), false)  // Surabaya bukan jaksel
  assert.equal(matchesLocation('Jakarta Selatan', 'jakpus'), false)  // Jakarta Selatan bukan Jakarta Pusat
  assert.equal(matchesLocation('Bandung', 'sby'), false)  // Bandung bukan sby
  assert.equal(matchesLocation('Singapore', 'jogja'), false)  // Singapore bukan jogja
  assert.equal(matchesLocation('Singapore', ''), true)  // kueri kosong: lolos
  assert.equal(matchesLocation(undefined, undefined), true)  // keduanya undefined: lolos
})

// Perilaku: kueri bernama properti bawaan Object (constructor, __proto__) tidak membuat error.
test('kueri bernama properti bawaan Object tidak membuat pencocokan error', () => {
  for (const q of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {  // empat nama properti bawaan Object
    assert.doesNotThrow(() => matchesLocation('Jakarta', q), q)  // tidak melempar
    assert.equal(matchesLocation('Jakarta', q), false, q)  // dan tidak cocok dengan apa pun
  }
})

// Perilaku: lokasi singkatan pengguna tidak dihitung "di luar target" untuk lowongan di kota yang sama.
test('rankJobC1: lokasi singkatan pengguna tidak dihitung "di luar target" untuk lowongan di kota yang sama', () => {
  // Fixture: satu lowongan fiktif di Jakarta Selatan.
  const job = {
    id: 'loc1',
    title: 'Backend Engineer',
    company: 'Acme',
    location: 'Jakarta Selatan',  // lokasi lowongan: Jakarta Selatan
    description: 'Node.js dan PostgreSQL',
    url: 'https://example.test/loc1',
  }
  const ctx = { keywords: 'backend engineer', skills: ['Node.js'], nowMs: Date.parse('2026-11-24T12:00:00Z') }  // konteks peringkat: kata kunci, skill, waktu beku
  const abbr = rankJobC1(job, { ...ctx, location: 'jaksel' })  // peringkat dengan singkatan jaksel
  const full = rankJobC1(job, { ...ctx, location: 'Jakarta Selatan' })  // peringkat dengan nama lengkap
  assert.equal(abbr.breakdown.locationFactor, 1)  // faktor lokasi 1 (tidak dikurangi)
  assert.equal(abbr.score, full.score)  // skor sama persis
})
