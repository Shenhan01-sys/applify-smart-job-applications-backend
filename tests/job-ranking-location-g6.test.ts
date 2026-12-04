import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rankJobC1 } from '../services/job-ranking.service.js'
import type { JobPosting } from '../mcp/shared/types.js'

/**
 * REQ-071 gelombang 2 (UAT-022): lowongan "remote" yang dibatasi negara lain (judul nyata Coinbase "Remote - USA") tidak boleh
 * dinilai cocok untuk pelamar di Indonesia, dan preferensi lokasi lunak ("any") menurunkan lowongan asing sedikit.
 * Lokasi di bawah adalah teks nyata dari tabel jobs (4 Des 2026).
 */

const NOW = Date.parse('2026-12-04T00:00:00Z')
const base = { id: 'x', company: 'PT Uji', description: 'Menguji aplikasi web.', url: 'https://example.test/x', title: 'QA Engineer' }
const job = (location: string, work_type?: JobPosting['work_type']): JobPosting => ({ ...base, location, work_type })
const factor = (j: JobPosting, ctx: { location: string; softLocation?: boolean }) =>
  rankJobC1(j, { keywords: 'QA Engineer', nowMs: NOW, ...ctx })

test('work_type remote dengan lokasi terbatas negara lain tidak lagi lolos penilaian lokasi (sebelumnya faktor 1.0)', () => {
  const usa = factor(job('Remote - USA', 'remote'), { location: 'Indonesia' })
  assert.equal(usa.breakdown.locationFactor, 0.55)
  assert.ok(usa.reasons.some((r) => /Lokasi di luar target \(Remote - USA\)/.test(r)))

  const discord = factor(job('San Francisco Bay Area or Remote (U.S.)', 'remote'), { location: 'Indonesia' })
  assert.equal(discord.breakdown.locationFactor, 0.55)
})

test('remote terbuka (tanpa negara, APAC, Indonesia) dan lokasi kosong pada lowongan remote tetap faktor 1.0', () => {
  for (const loc of ['Remote', 'APAC - Remote', 'Remote - Indonesia', '']) {
    assert.equal(factor(job(loc, 'remote'), { location: 'Jakarta' }).breakdown.locationFactor, 1, loc || '(kosong)')
  }
})

test('lokasi yang cocok = 1.0, di luar target = 0.55, kosong = 0.85 (perilaku lama tetap)', () => {
  assert.equal(factor(job('Jakarta, ID, Indonesia', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 1)
  assert.equal(factor(job('Hong Kong', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 0.55)
  assert.equal(factor(job('', 'on-site'), { location: 'Indonesia' }).breakdown.locationFactor, 0.85)
})

test('preferensi lunak ("any"): lowongan asing turun ke 0.8 dengan alasan yang jujur, Indonesia dan remote terbuka tetap 1.0', () => {
  const soft = { location: 'Indonesia, Remote', softLocation: true }
  const hk = factor(job('Hong Kong', 'on-site'), soft)
  assert.equal(hk.breakdown.locationFactor, 0.8)
  assert.ok(hk.reasons.includes('Di luar Indonesia dan remote terbuka (Hong Kong)'))
  assert.equal(factor(job('Remote - USA', 'remote'), soft).breakdown.locationFactor, 0.8)
  assert.equal(factor(job('Jakarta, ID, Indonesia', 'on-site'), soft).breakdown.locationFactor, 1)
  assert.equal(factor(job('Remote', 'remote'), soft).breakdown.locationFactor, 1)

  const jakarta = factor(job('Jakarta, ID, Indonesia', 'on-site'), soft)
  assert.ok((jakarta.score ?? 0) > (hk.score ?? 0), 'skor total ikut turun')
})

test('kelompok sinonim QA memuat tester dan quality engineer, dan skor tetap dihitung dari judul', () => {
  const r = rankJobC1({ ...base, title: 'Software Tester', location: 'Jakarta' }, { keywords: 'QA', nowMs: NOW, location: 'Jakarta' })
  assert.ok(r.matchedSynonyms.includes('qa'))
  assert.ok((r.breakdown.fit ?? 0) >= 80)
})
