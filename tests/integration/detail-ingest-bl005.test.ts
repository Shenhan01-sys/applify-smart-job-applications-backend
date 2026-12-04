// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
import { test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'

/**
 * Integrasi BL-005 dan BL-022: POST /api/automation/search pada server backend sungguhan (authMiddleware, rute, AutomationService,
 * klien supabase-js) terhadap Supabase tiruan strik. Portal = adapter Dealls ASLI yang membaca jawaban API pencarian Dealls asli
 * (4 Des 2026); halaman detailnya = tiga halaman Dealls asli. Tidak ada permintaan keluar.
 *
 * Skema tiruan dibangun dari database/schema.sql dan migrasi tanpa DRAFT_, jadi kolom jobs.detail_state (DRAFT) TIDAK ada di sini:
 * ini sama dengan production sebelum migrasi dijalankan. Alur harus tetap berhasil tanpa kolom itu.
 */
const h = await import('../helpers/backendHarness.ts')
const { api, fake, USER_A, uuid } = h
const { detailEnrichQueue, detailEnrichSettings } = await import('../../services/job-detail-ingest.service.ts')
const { fakePortalFetch, searchDocs, pageUrl, DEXA_KEY, BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY } = await import('../helpers/deallsBl005.ts')

// Pencarian Dealls (api.sejutacita.id) dijawab dari fixture asli; selain itu tetap dijaga penjaga harness (hanya 127.0.0.1).
const guarded = globalThis.fetch
const apiCalls: string[] = []
globalThis.fetch = (async (input: any, init?: any) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (u.hostname === 'api.sejutacita.id') {
    apiCalls.push(u.href)
    return new Response(JSON.stringify({ code: 200, data: { docs: searchDocs, totalDocs: searchDocs.length, totalPages: 1, page: 1 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return guarded(input, init)
}) as typeof fetch

let portal = fakePortalFetch()
detailEnrichSettings.spacingMs = 0
detailEnrichSettings.fetchImpl = ((input: any, init?: any) => portal.impl(input, init)) as typeof fetch

beforeEach(async () => {
  await detailEnrichQueue.idle()
  detailEnrichQueue.forgetTried()
  fake.reset()
  apiCalls.length = 0
  portal = fakePortalFetch()
  fake.seed('user_automation_settings', { user_id: USER_A.id, search_keywords: ['software quality assurance data analyst ai engineer'] })
  fake.seed('user_skills', { id: uuid('5c11'), user_id: USER_A.id, name: 'Python', proficiency_level: 3 })
})
after(async () => {
  globalThis.fetch = guarded
  await fake.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()
})

const search = () => api('POST', '/api/automation/search', { body: { platforms: ['dealls'], location: 'any' } })
const jobByUrl = (key: string) => fake.rows('jobs').find((r: any) => r.external_url === pageUrl(key))

test('pencarian menyimpan tiga lowongan ringkasan lalu melengkapinya di latar; jawaban membawa ringkasan pelengkapan', async () => {
  const r = await search()
  assert.equal(r.status, 200, r.text)
  assert.ok(apiCalls.length >= 1)
  assert.equal(r.body.ingest.inserted, 3)
  assert.equal(r.body.ingest.failed, 0)
  assert.deepEqual(r.body.ingest.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })

  await detailEnrichQueue.idle()
  assert.equal(portal.calls.length, 3, 'satu permintaan halaman per lowongan')
  assert.deepEqual([...portal.calls].sort(), [DEXA_KEY, BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY].map(pageUrl).sort())

  const dexa = jobByUrl(DEXA_KEY)
  assert.equal(dexa.requirements.length, 7)
  assert.ok(!dexa.requirements.includes('QA Automation'))
  assert.ok(dexa.description.length >= 600)
  const analyst = jobByUrl(BITHEALTH_ANALYST_KEY)
  assert.equal(analyst.requirements.length, 5)
  assert.ok(analyst.description.length >= 600)
  assert.equal(jobByUrl(BITHEALTH_AI_KEY).requirements.length, 7)
  assert.ok(fake.rows('jobs').every((x: any) => !('detail_state' in x)), 'kolom belum ada di skema ini, tidak ditulis')

  const scan = fake.rows('application_logs').find((x: any) => x.action === 'scan')!
  assert.deepEqual(scan.details.ingest.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })
})

test('pemindaian berikutnya tidak membuka halaman portal lagi untuk lowongan yang sudah lengkap', async () => {
  assert.equal((await search()).status, 200)
  await detailEnrichQueue.idle()
  assert.equal(portal.calls.length, 3)
  const again = await search()
  assert.equal(again.status, 200, again.text)
  assert.equal(again.body.ingest.duplicates, 3)
  assert.deepEqual(again.body.ingest.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })
  await detailEnrichQueue.idle()
  assert.equal(portal.calls.length, 3)
})

test('halaman portal gagal (HTTP 500): pencarian tetap 200, baris tetap ringkasan, dan tidak dicoba lagi pada pemindaian berikutnya (jeda coba ulang)', async () => {
  portal = fakePortalFetch({ status: { [DEXA_KEY]: 500, [BITHEALTH_ANALYST_KEY]: 500, [BITHEALTH_AI_KEY]: 500 } })
  const r = await search()
  assert.equal(r.status, 200, r.text)
  assert.equal(r.body.ingest.inserted, 3)
  await detailEnrichQueue.idle()
  assert.equal(portal.calls.length, 3)
  assert.equal(jobByUrl(DEXA_KEY).description.length, 68)
  assert.deepEqual(jobByUrl(DEXA_KEY).requirements, ['QA Automation'])

  const again = await search()
  assert.equal(again.body.ingest.detail.thin, 3)
  assert.equal(again.body.ingest.detail.queued, 0, 'baru dicoba: menunggu jeda')
  await detailEnrichQueue.idle()
  assert.equal(portal.calls.length, 3)
})
