// Berkas tes ini menguji: services/extension-presence.js, services/extension-wait-reason.js. Isinya 9 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: database Supabase dipalsukan di memori; route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan).
// Jalankan: npx tsx --test tests/extension-presence.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import test, { beforeEach } from 'node:test'  // Impor test, beforeEach dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import {
  EXTENSION_PRESENCE_MIN_WRITE_MS,  // Impor EXTENSION_PRESENCE_MIN_WRITE_MS
  EXTENSION_PRESENCE_WINDOW_MS,  // Impor EXTENSION_PRESENCE_WINDOW_MS
  recordExtensionSeen,  // Impor recordExtensionSeen
  resetExtensionPresenceThrottle,  // Impor resetExtensionPresenceThrottle
} from '../services/extension-presence.js'  // Sumber impor: ../services/extension-presence.js
import { NO_EXTENSION_SEEN_AFTER_MS } from '../services/extension-wait-reason.js'  // Impor NO_EXTENSION_SEEN_AFTER_MS dari ../services/extension-wait-reason.js
import { buildApp, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor buildApp, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

// STATUS REQ-056: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/extension-presence.test.ts) | E2E BELUM
// Sinyal kehadiran ekstensi: tulis extension_last_seen_at saat claim/heartbeat, dibatasi 30 detik, aman sebelum migrasi.

const T0 = Date.parse('2026-12-05T10:00:00Z')  // Panggil Date.parse
const settingsOf = (store: any) => store.tables.user_automation_settings  // Pembantu tes: fungsi settingsOf

beforeEach(() => resetExtensionPresenceThrottle())

// Skenario uji: recordExtensionSeen: memperbarui baris pengaturan yang ada, tanpa menambah baris
test('recordExtensionSeen: memperbarui baris pengaturan yang ada, tanpa menambah baris', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [{ id: 's1', user_id: USER_ID, pause_before_submit: true }] })  // Siapkan database palsu di memori
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0)), true)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0)) sama dengan true
  assert.equal(settingsOf(store).length, 1)  // Cek: settingsOf(store).length sama dengan 1
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0).toISOString())  // Cek: settingsOf(store)[0].extension_last_seen_at sama dengan new Date(T0).toISOString()
  assert.equal(settingsOf(store)[0].pause_before_submit, true)  // Cek: settingsOf(store)[0].pause_before_submit sama dengan true
})

// Skenario uji: recordExtensionSeen: pengguna tanpa baris pengaturan dibuatkan baris (default tabel), sekali
test('recordExtensionSeen: pengguna tanpa baris pengaturan dibuatkan baris (default tabel), sekali', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [] })  // Siapkan database palsu di memori
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0)), true)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0)) sama dengan true
  assert.equal(settingsOf(store).length, 1)  // Cek: settingsOf(store).length sama dengan 1
  assert.equal(settingsOf(store)[0].user_id, USER_ID)  // Cek: settingsOf(store)[0].user_id sama dengan USER_ID
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0).toISOString())  // Cek: settingsOf(store)[0].extension_last_seen_at sama dengan new Date(T0).toISOString()
})

// Skenario uji: recordExtensionSeen: dibatasi satu tulis per 30 detik per pengguna; sesudahnya menulis lagi
test('recordExtensionSeen: dibatasi satu tulis per 30 detik per pengguna; sesudahnya menulis lagi', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [{ id: 's1', user_id: USER_ID }] })  // Siapkan database palsu di memori
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0)), true)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0)) sama dengan true
  const writesBefore = store.calls.length
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0 + EXTENSION_PRESENCE_MIN_WRITE_MS - 1)), false)
  assert.equal(store.calls.length, writesBefore, 'tidak ada query database dalam jeda')  // Cek: store.calls.length sama dengan writesBefore (tidak ada query database dalam jeda)
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0).toISOString())  // Cek: settingsOf(store)[0].extension_last_seen_at sama dengan new Date(T0).toISOString()
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0 + EXTENSION_PRESENCE_MIN_WRITE_MS)), true)
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0 + EXTENSION_PRESENCE_MIN_WRITE_MS).toISOString())
})

// Skenario uji: recordExtensionSeen: kolom belum ada (migrasi belum diterapkan) tidak melempar dan tidak diulang tiap polling
test('recordExtensionSeen: kolom belum ada (migrasi belum diterapkan) tidak melempar dan tidak diulang tiap polling', async () => {
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    { user_automation_settings: [{ id: 's1', user_id: USER_ID }] },
    { missingColumns: { user_automation_settings: ['extension_last_seen_at'] } }
  )
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0)), false)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0)) sama dengan false
  const calls = store.calls.length
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0 + 60_000)), false)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0 + 60_000)) sama dengan false
  assert.equal(store.calls.length, calls, 'menunggu jeda panjang sebelum mencoba lagi')  // Cek: store.calls.length sama dengan calls (menunggu jeda panjang sebelum mencoba lagi)
  assert.equal('extension_last_seen_at' in settingsOf(store)[0], false)  // Cek: 'extension_last_seen_at' in settingsOf(store)[0] sama dengan false
})

// Skenario uji: recordExtensionSeen: galat database lain tidak melempar
test('recordExtensionSeen: galat database lain tidak melempar', async () => {
  const store = makeExtensionTestDb({}, { failTables: { user_automation_settings: { code: '57014', message: 'timeout' } } })  // Siapkan database palsu di memori
  assert.equal(await recordExtensionSeen(store.db, USER_ID, new Date(T0)), false)  // Cek: await recordExtensionSeen(store.db, USER_ID, new Date(T0)) sama dengan false
})

async function api(options: Parameters<typeof makeExtensionTestDb>[1] = {}, seed: Record<string, any[]> = {}) {  // Pembantu tes: fungsi api
  const store = makeExtensionTestDb({ user_automation_settings: [{ id: 's1', user_id: USER_ID }], automation_queue: [], ...seed }, options)  // Siapkan database palsu di memori
  const clock = { ms: T0 }
  const app = buildApp({ db: store.db, primaryUserId: USER_ID, now: () => clock.ms })  // Aplikasi ekstensi uji dengan database palsu
  const { token } = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json()
  const post = (url: string) => app.inject({ method: 'POST', url: `/api/extension${url}`, headers: { authorization: `Bearer ${token}` }, payload: {} })  // Pembantu tes: fungsi post
  return { store, clock, post }
}

// Skenario uji: POST /jobs/claim: antrean kosong (204) tetap mencatat kehadiran ekstensi
test('POST /jobs/claim: antrean kosong (204) tetap mencatat kehadiran ekstensi', async () => {
  const { store, post } = await api()  // Panggil api
  const res = await post('/jobs/claim')  // Panggil post
  assert.equal(res.statusCode, 204)  // Cek: res.statusCode sama dengan 204
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0).toISOString())  // Cek: settingsOf(store)[0].extension_last_seen_at sama dengan new Date(T0).toISOString()
})

// Skenario uji: POST /jobs/claim: kolom kehadiran belum ada tidak pernah menjadi 500; klaim berjalan seperti biasa
test('POST /jobs/claim: kolom kehadiran belum ada tidak pernah menjadi 500; klaim berjalan seperti biasa', async () => {
  const { store, post } = await api({ missingColumns: { user_automation_settings: ['extension_last_seen_at'] } })  // Panggil api
  const res = await post('/jobs/claim')  // Panggil post
  assert.equal(res.statusCode, 204)  // Cek: res.statusCode sama dengan 204
  assert.equal('extension_last_seen_at' in settingsOf(store)[0], false)  // Cek: 'extension_last_seen_at' in settingsOf(store)[0] sama dengan false
})

// Skenario uji: POST /jobs/:id/heartbeat mencatat kehadiran (walau tugasnya tidak ditemukan)
test('POST /jobs/:id/heartbeat mencatat kehadiran (walau tugasnya tidak ditemukan)', async () => {
  const { store, post } = await api()  // Panggil api
  await post('/jobs/aaaaaaaa-1111-4111-8111-111111111111/heartbeat')  // Panggil post
  assert.equal(settingsOf(store)[0].extension_last_seen_at, new Date(T0).toISOString())  // Cek: settingsOf(store)[0].extension_last_seen_at sama dengan new Date(T0).toISOString()
})

// Skenario uji: ambang kehadiran selaras: backend "ekstensi belum terlihat" = 60 detik (sama dengan frontend); jendela tersambung worker = 180 detik
test('ambang kehadiran selaras: backend "ekstensi belum terlihat" = 60 detik (sama dengan frontend); jendela tersambung worker = 180 detik', () => {
  assert.equal(NO_EXTENSION_SEEN_AFTER_MS, 60_000)  // Cek: NO_EXTENSION_SEEN_AFTER_MS sama dengan 60_000
  assert.equal(EXTENSION_PRESENCE_WINDOW_MS, 180_000)  // Cek: EXTENSION_PRESENCE_WINDOW_MS sama dengan 180_000
})
