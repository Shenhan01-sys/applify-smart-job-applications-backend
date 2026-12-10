// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-ingest-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
// Jenis: integrasi penuh via backendHarness. Portal Dealls ditiru dengan fixture data asli (tests/helpers/deallsBl005.ts); tidak ada permintaan keluar. Jalankan dengan `npx tsx --test` pada file ini.
// Tes integrasi: POST /api/automation/search untuk portal Dealls: lowongan disimpan ringkas dulu, lalu dilengkapi dari halaman detail di latar belakang.
import { test, beforeEach, after } from 'node:test'  // test, beforeEach, after dari node:test
import assert from 'node:assert/strict'  // assert strict

/**
 * Integrasi BL-005 dan BL-022: POST /api/automation/search pada server backend sungguhan (authMiddleware, rute, AutomationService,
 * klien supabase-js) terhadap Supabase tiruan strik. Portal = adapter Dealls ASLI yang membaca jawaban API pencarian Dealls asli
 * (4 Des 2026); halaman detailnya = tiga halaman Dealls asli. Tidak ada permintaan keluar.
 *
 * Skema tiruan dibangun dari database/schema.sql dan migrasi tanpa DRAFT_, jadi kolom jobs.detail_state (DRAFT) TIDAK ada di sini:
 * ini sama dengan production sebelum migrasi dijalankan. Alur harus tetap berhasil tanpa kolom itu.
 */
const h = await import('../helpers/backendHarness.ts')  // helper harness (api, db tiruan, user A, uuid)
const { api, fake, USER_A, uuid } = h
const { detailEnrichQueue, detailEnrichSettings } = await import('../../services/job-detail-ingest.service.ts')  // antrean dan pengaturan pelengkapan detail (service yang diuji)
const { fakePortalFetch, searchDocs, pageUrl, DEXA_KEY, BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY } = await import('../helpers/deallsBl005.ts')  // fixture Dealls: fetch portal palsu, dokumen pencarian, URL, dan kunci lowongan

// Pencarian Dealls (api.sejutacita.id) dijawab dari fixture asli; selain itu tetap dijaga penjaga harness (hanya 127.0.0.1).
const guarded = globalThis.fetch  // simpan fetch yang sudah dijaga harness
const apiCalls: string[] = []  // catatan URL API yang dipanggil
// Ganti fetch global: host API pencarian Dealls dijawab fixture, host lain tetap lewat penjaga harness.
globalThis.fetch = (async (input: any, init?: any) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)  // baca host dari input
  if (u.hostname === 'api.sejutacita.id') {  // host API pencarian Dealls
    apiCalls.push(u.href)  // catat panggilan
    return new Response(JSON.stringify({ code: 200, data: { docs: searchDocs, totalDocs: searchDocs.length, totalPages: 1, page: 1 } }), {  // jawaban API palsu berisi dokumen fixture
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return guarded(input, init)  // host lain: teruskan ke fetch yang dijaga
}) as typeof fetch

let portal = fakePortalFetch()  // portal halaman detail palsu
detailEnrichSettings.spacingMs = 0  // jeda antar permintaan dinolkan agar tes cepat
detailEnrichSettings.fetchImpl = ((input: any, init?: any) => portal.impl(input, init)) as typeof fetch  // antrean detail memakai fetch portal palsu

// Sebelum tiap tes: tunggu antrean kosong, lupakan percobaan lama, reset data, dan pasang portal baru.
beforeEach(async () => {
  await detailEnrichQueue.idle()  // tunggu antrean latar selesai
  detailEnrichQueue.forgetTried()  // lupakan catatan "sudah dicoba"
  fake.reset()  // reset data
  apiCalls.length = 0  // kosongkan catatan API
  portal = fakePortalFetch()  // portal baru
  fake.seed('user_automation_settings', { user_id: USER_A.id, search_keywords: ['software quality assurance data analyst ai engineer'] })  // tanam kata kunci pencarian user
  fake.seed('user_skills', { id: uuid('5c11'), user_id: USER_A.id, name: 'Python', proficiency_level: 3 })  // tanam satu skill
})
after(async () => {  // setelah semua tes: pulihkan fetch, tutup server
  globalThis.fetch = guarded  // pulihkan fetch
  await fake.close()  // tutup Supabase tiruan
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref()  // paksa proses selesai
})

const search = () => api('POST', '/api/automation/search', { body: { platforms: ['dealls'], location: 'any' } })  // search(): panggil pencarian Dealls
const jobByUrl = (key: string) => fake.rows('jobs').find((r: any) => r.external_url === pageUrl(key))  // jobByUrl: cari baris lowongan dari kunci Dealls

// Perilaku: pencarian menyimpan tiga lowongan ringkas, lalu melengkapinya di latar; jawaban memuat ringkasan pelengkapan.
// Dicegah: lowongan hanya berisi judul sehingga pencocokan dan surat lamaran kekurangan data.
test('pencarian menyimpan tiga lowongan ringkasan lalu melengkapinya di latar; jawaban membawa ringkasan pelengkapan', async () => {
  const r = await search()  // jalankan pencarian
  assert.equal(r.status, 200, r.text)  // harapan: 200
  assert.ok(apiCalls.length >= 1)  // harapan: API pencarian dipanggil
  assert.equal(r.body.ingest.inserted, 3)  // harapan: 3 lowongan baru
  assert.equal(r.body.ingest.failed, 0)  // harapan: 0 gagal
  assert.deepEqual(r.body.ingest.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })  // harapan: ringkasan: 3 tipis, 3 diantre

  await detailEnrichQueue.idle()  // tunggu pelengkapan selesai
  assert.equal(portal.calls.length, 3, 'satu permintaan halaman per lowongan')  // harapan: satu permintaan halaman per lowongan
  assert.deepEqual([...portal.calls].sort(), [DEXA_KEY, BITHEALTH_ANALYST_KEY, BITHEALTH_AI_KEY].map(pageUrl).sort())  // harapan: URL yang diminta tepat tiga lowongan itu

  const dexa = jobByUrl(DEXA_KEY)  // lowongan Dexa
  assert.equal(dexa.requirements.length, 7)  // harapan: 7 persyaratan
  assert.ok(!dexa.requirements.includes('QA Automation'))  // harapan: persyaratan ringkas lama hilang
  assert.ok(dexa.description.length >= 600)  // harapan: deskripsi panjang
  const analyst = jobByUrl(BITHEALTH_ANALYST_KEY)  // lowongan analis
  assert.equal(analyst.requirements.length, 5)  // harapan: 5 persyaratan
  assert.ok(analyst.description.length >= 600)  // harapan: deskripsi panjang
  assert.equal(jobByUrl(BITHEALTH_AI_KEY).requirements.length, 7)  // harapan: lowongan AI 7 persyaratan
  assert.ok(fake.rows('jobs').every((x: any) => !('detail_state' in x)), 'kolom belum ada di skema ini, tidak ditulis')  // harapan: kolom detail_state tidak ditulis (belum ada di skema)

  const scan = fake.rows('application_logs').find((x: any) => x.action === 'scan')!  // log pemindaian
  assert.deepEqual(scan.details.ingest.detail, { enabled: true, thin: 3, queued: 3, deferred: 0 })  // harapan: log memuat ringkasan yang sama
})

// Perilaku: pemindaian berikutnya tidak membuka halaman portal lagi untuk lowongan yang sudah lengkap.
// Dicegah: beban berulang ke portal dan risiko diblokir.
test('pemindaian berikutnya tidak membuka halaman portal lagi untuk lowongan yang sudah lengkap', async () => {
  assert.equal((await search()).status, 200)  // pencarian pertama
  await detailEnrichQueue.idle()  // tunggu pelengkapan
  assert.equal(portal.calls.length, 3)  // harapan: 3 permintaan halaman
  const again = await search()  // pencarian kedua
  assert.equal(again.status, 200, again.text)  // harapan: 200
  assert.equal(again.body.ingest.duplicates, 3)  // harapan: 3 duplikat
  assert.deepEqual(again.body.ingest.detail, { enabled: true, thin: 0, queued: 0, deferred: 0 })  // harapan: tidak ada yang perlu dilengkapi
  await detailEnrichQueue.idle()  // tunggu antrean
  assert.equal(portal.calls.length, 3)  // harapan: tidak ada permintaan halaman baru
})

// Perilaku: bila halaman portal gagal (HTTP 500), pencarian tetap 200, baris tetap ringkas, dan tidak dicoba lagi sampai jeda lewat.
test('halaman portal gagal (HTTP 500): pencarian tetap 200, baris tetap ringkasan, dan tidak dicoba lagi pada pemindaian berikutnya (jeda coba ulang)', async () => {
  portal = fakePortalFetch({ status: { [DEXA_KEY]: 500, [BITHEALTH_ANALYST_KEY]: 500, [BITHEALTH_AI_KEY]: 500 } })  // portal palsu yang menjawab 500
  const r = await search()  // cari
  assert.equal(r.status, 200, r.text)  // harapan: 200
  assert.equal(r.body.ingest.inserted, 3)  // harapan: 3 baru
  await detailEnrichQueue.idle()  // tunggu antrean
  assert.equal(portal.calls.length, 3)  // harapan: 3 percobaan
  assert.equal(jobByUrl(DEXA_KEY).description.length, 68)  // harapan: deskripsi tetap ringkas (68 karakter)
  assert.deepEqual(jobByUrl(DEXA_KEY).requirements, ['QA Automation'])  // harapan: persyaratan tetap ringkas

  const again = await search()  // pencarian kedua
  assert.equal(again.body.ingest.detail.thin, 3)  // harapan: masih 3 lowongan tipis
  assert.equal(again.body.ingest.detail.queued, 0, 'baru dicoba: menunggu jeda')  // harapan: belum diantre karena jeda
  await detailEnrichQueue.idle()  // tunggu antrean
  assert.equal(portal.calls.length, 3)  // harapan: tidak ada permintaan baru
})
