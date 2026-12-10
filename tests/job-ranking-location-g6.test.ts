// Tes unit: faktor lokasi pada penilaian lowongan (services/job-ranking.service.ts, rankJobC1): lowongan remote yang dibatasi negara lain dan preferensi lokasi lunak.
// Jenis: unit murni. Lokasi di tes adalah teks nyata dari tabel jobs. Jalan: `npx tsx --test tests/job-ranking-location-g6.test.ts`.
import { test } from 'node:test'  // test
import assert from 'node:assert/strict'  // assert strict
import { rankJobC1 } from '../services/job-ranking.service.js'  // rankJobC1: hitung skor dan faktor lokasi satu lowongan
import type { JobPosting } from '../mcp/shared/types.js'  // tipe lowongan

/**
 * REQ-071 gelombang 2 (UAT-022): lowongan "remote" yang dibatasi negara lain (judul nyata Coinbase "Remote - USA") tidak boleh
 * dinilai cocok untuk pelamar di Indonesia, dan preferensi lokasi lunak ("any") menurunkan lowongan asing sedikit.
 * Lokasi di bawah adalah teks nyata dari tabel jobs (4 Des 2026).
 */

const NOW = Date.parse('2026-12-04T00:00:00Z')  // waktu acuan tetap agar skor tidak berubah menurut hari
const base = { id: 'x', company: 'PT Uji', description: 'Menguji aplikasi web.', url: 'https://example.test/x', title: 'QA Engineer' }  // dasar lowongan contoh
const job = (location: string, work_type?: JobPosting['work_type']): JobPosting => ({ ...base, location, work_type })  // job(): buat lowongan dengan lokasi dan tipe kerja tertentu
const factor = (j: JobPosting, ctx: { location: string; softLocation?: boolean }) =>  // factor(): hitung penilaian dengan konteks lokasi pengguna
  rankJobC1(j, { keywords: 'QA Engineer', nowMs: NOW, ...ctx })

// Perilaku: remote dengan lokasi terbatas negara lain tidak lagi mendapat faktor lokasi penuh.
// Dicegah: pelamar di Indonesia diberi lowongan "Remote - USA" yang sebenarnya tidak bisa diambilnya.
test('work_type remote dengan lokasi terbatas negara lain tidak lagi lolos penilaian lokasi (sebelumnya faktor 1.0)', () => {
  const usa = factor(job('Remote - USA', 'remote'), { location: 'Indonesia' })  // lowongan remote USA, pelamar di Indonesia
  assert.equal(usa.breakdown.locationFactor, 0.55)  // harapan: faktor lokasi 0,55
  assert.ok(usa.reasons.some((r) => /Lokasi di luar target \(Remote - USA\)/.test(r)))  // harapan: alasan menyebut lokasi di luar target

  const discord = factor(job('San Francisco Bay Area or Remote (U.S.)', 'remote'), { location: 'Indonesia' })  // lowongan remote khusus AS lainnya
  assert.equal(discord.breakdown.locationFactor, 0.55)  // harapan: faktor 0,55
})

// Perilaku: remote terbuka (tanpa negara, APAC, Indonesia) dan lokasi kosong pada remote tetap faktor 1.
test('remote terbuka (tanpa negara, APAC, Indonesia) dan lokasi kosong pada lowongan remote tetap faktor 1.0', () => {
  for (const loc of ['Remote', 'APAC - Remote', 'Remote - Indonesia', '']) {  // empat bentuk lokasi yang sah
    assert.equal(factor(job(loc, 'remote'), { location: 'Jakarta' }).breakdown.locationFactor, 1, loc || '(kosong)')  // harapan: faktor 1 (pesan gagal memuat lokasi yang diuji)
  }
})

// Perilaku: aturan lama tetap: lokasi cocok 1, di luar target 0,55, kosong 0,85.
test('lokasi yang cocok = 1.0, di luar target = 0.55, kosong = 0.85 (perilaku lama tetap)', () => {
  assert.equal(factor(job('Jakarta, ID, Indonesia', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 1)  // Jakarta untuk target Indonesia: 1
  assert.equal(factor(job('Hong Kong', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 0.55)  // Hong Kong: 0,55
  assert.equal(factor(job('', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 0.85)  // lokasi kosong: 0,85
})

// Perilaku: preferensi lunak (any): lowongan asing turun ke 0,8 dengan alasan jujur; Indonesia dan remote terbuka tetap 1.
test('preferensi lunak ("any"): lowongan asing turun ke 0.8 dengan alasan yang jujur, Indonesia dan remote terbuka tetap 1.0', () => {
  const soft = { location: 'Indonesia, Remote', softLocation: true }  // preferensi: Indonesia atau remote, bersifat lunak
  const hk = factor(job('Hong Kong', 'on-site'), soft)  // lowongan Hong Kong
  assert.equal(hk.breakdown.locationFactor, 0.8)  // harapan: faktor 0,8
  assert.ok(hk.reasons.includes('Di luar Indonesia dan remote terbuka (Hong Kong)'))  // harapan: alasan jujur
  assert.equal(factor(job('Remote - USA', 'remote'), soft).breakdown.locationFactor, 0.8)  // remote USA: 0,8
  assert.equal(factor(job('Jakarta, ID, Indonesia', 'on-site'), soft).breakdown.locationFactor, 1)  // Jakarta: 1
  assert.equal(factor(job('Remote', 'remote'), soft).breakdown.locationFactor, 1)  // remote terbuka: 1

  const jakarta = factor(job('Jakarta, ID, Indonesia', 'on-site'), soft)  // lowongan Jakarta
  assert.ok((jakarta.score ?? 0) > (hk.score ?? 0), 'skor total ikut turun')  // harapan: skor total Jakarta lebih tinggi daripada Hong Kong
})

// Perilaku: kelompok sinonim QA memuat tester dan quality engineer; skor tetap dihitung dari judul.
test('kelompok sinonim QA memuat tester dan quality engineer, dan skor tetap dihitung dari judul', () => {
  const r = rankJobC1({ ...base, title: 'Software Tester', location: 'Jakarta' }, { keywords: 'QA', nowMs: NOW, location: 'Jakarta' })  // hitung lowongan "Software Tester" untuk kata kunci QA
  assert.ok(r.matchedSynonyms.includes('qa'))  // harapan: sinonim qa terdeteksi
  assert.ok((r.breakdown.fit ?? 0) >= 80)  // harapan: kecocokan minimal 80
})
