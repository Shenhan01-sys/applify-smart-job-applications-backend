// Tes integrasi untuk api/routes/automation.ts (PUT /api/automation/settings dan POST /search) dan services/automation-settings (sanitizeSettingsPatch, coerceSettingsNumber).
// Yang dijamin: pengaturan otomasi hanya menyimpan kolom yang diizinkan milik pemanggil, angka dan daftar dibersihkan, galat database tidak bocor ke klien, dan perubahan pengaturan membuang cache planner.
// Padanan Laravel: FormRequest dengan fillable dan validasi, lalu feature test PUT. Database dipalsukan dengan makeExtensionTestDb. Jalankan: npx tsx --test tests/automation-settings.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { automationRoutes } from '../api/routes/automation.js'  // Impor automationRoutes dari ../api/routes/automation.js
import { ExtensionPlanner } from '../services/extension-planner.js'  // Impor ExtensionPlanner dari ../services/extension-planner.js
import { coerceSettingsNumber, EDITABLE_SETTINGS_COLUMNS, sanitizeSettingsPatch } from '../services/automation-settings.js'  // Impor coerceSettingsNumber, EDITABLE_SETTINGS_COLUMNS, sanitize... dari ../services/automation-settings.js
import { KEYWORDS_REQUIRED_MESSAGE, SearchInputError } from '../services/automation.service.js'  // Impor KEYWORDS_REQUIRED_MESSAGE, SearchInputError dari ../services/automation.service.js
import { makeExtensionTestDb, OTHER_USER_ID, USER_ID } from './extension-test-db.js'  // Impor makeExtensionTestDb, OTHER_USER_ID, USER_ID dari ./extension-test-db.js

/**
 * PUT /api/automation/settings menulis dengan kunci service-role. Badan permintaan tidak boleh disebar ke
 * insert/update: `user_id` kiriman klien tidak boleh menimpa milik pemanggil, kolom tak dikenal dibuang.
 */

// Membangun aplikasi Fastify uji; userId null berarti belum login
async function buildApp(db: any, userId: string | null = USER_ID) {
  // Aplikasi Fastify
  const app = Fastify()
  // Pengganti middleware auth
  app.addHook('preHandler', async (req) => {
    // Isi req.user hanya bila ada userId
    if (userId) (req as any).user = { id: userId }
  })
  // Daftarkan route otomasi
  await app.register(automationRoutes, { prefix: '/api/automation', db })
  // Kembalikan app
  return app
}

// Pembantu: PUT pengaturan dengan payload tertentu
const put = (app: any, payload: unknown) => app.inject({ method: 'PUT', url: '/api/automation/settings', payload })

// Tes: user_id, id, created_at, dan kolom tak dikenal dibuang; baris selalu milik pemanggil (mass assignment aman)
test('PUT /settings: user_id, id, created_at, kolom tak dikenal dibuang; baris selalu milik pemanggil', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji

  // Kirim payload dengan kolom terlarang
  const res = await put(app, {
    // user_id orang lain: harus diabaikan
    user_id: OTHER_USER_ID,
    // id sembarang: harus diabaikan
    id: 'id-sembarang',
    // created_at sembarang: harus diabaikan
    created_at: '2001-01-01T00:00:00Z',
    updated_at: '2001-01-01T00:00:00Z',
    // is_admin: tidak ada di daftar putih
    is_admin: true,
    first_name: 'Budi',
  })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  // Baris yang tersimpan
  const rows = store.tables.user_automation_settings
  assert.equal(rows.length, 1)  // Cek: rows.length sama dengan 1
  assert.equal(rows[0].user_id, USER_ID)  // Cek: rows[0].user_id sama dengan USER_ID
  assert.equal(rows[0].first_name, 'Budi')  // Cek: rows[0].first_name sama dengan 'Budi'
  assert.equal('is_admin' in rows[0], false)  // Cek: 'is_admin' in rows[0] sama dengan false
  assert.notEqual(rows[0].id, 'id-sembarang')  // Cek: rows[0].id tidak sama dengan 'id-sembarang'
  assert.notEqual(rows[0].created_at, '2001-01-01T00:00:00Z')  // Cek: rows[0].created_at tidak sama dengan '2001-01-01T00:00:00Z'
  assert.equal(res.json().user_id, USER_ID)  // Cek: res.json().user_id sama dengan USER_ID
})

// Tes: update tidak menyentuh baris pengguna lain walau badan memuat user_id orang lain
test('PUT /settings: update tidak menyentuh baris pengguna lain walau badan memuat user_id orang lain', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    // Dua baris milik dua pengguna
    user_automation_settings: [
      { id: 'row-a', user_id: USER_ID, first_name: 'Budi' },
      { id: 'row-b', user_id: OTHER_USER_ID, first_name: 'Sari' },
    ],
  })
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji

  // Kirim payload yang menyasar baris orang lain
  const res = await put(app, { user_id: OTHER_USER_ID, id: 'row-b', first_name: 'Dimas' })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  // Dua baris setelah update
  const [a, b] = store.tables.user_automation_settings
  assert.equal(a.first_name, 'Dimas')  // Cek: a.first_name sama dengan 'Dimas'
  assert.equal(a.user_id, USER_ID)  // Cek: a.user_id sama dengan USER_ID
  assert.equal(b.first_name, 'Sari')  // Cek: b.first_name sama dengan 'Sari'
  assert.equal(b.user_id, OTHER_USER_ID)  // Cek: b.user_id sama dengan OTHER_USER_ID
})

// Tes: gaji, CTC, masa pemberitahuan kosong, 0, atau NaN menjadi null; angka sah tetap
test('PUT /settings: gaji, CTC, masa pemberitahuan kosong/0/NaN menjadi null; angka sah tetap', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji

  // Kirim nilai tidak sah
  await put(app, { desired_salary: 0, current_ctc: '', notice_period: 'abc' })
  // Baris tersimpan
  let row = store.tables.user_automation_settings[0]
  assert.equal(row.desired_salary, null)  // Cek: row.desired_salary sama dengan null
  assert.equal(row.current_ctc, null)  // Cek: row.current_ctc sama dengan null
  assert.equal(row.notice_period, null)  // Cek: row.notice_period sama dengan null

  // Kirim nilai sah
  await put(app, { desired_salary: 8_500_000, current_ctc: '6000000', notice_period: 14 })
  // Baris tersimpan
  row = store.tables.user_automation_settings[0]
  assert.equal(row.desired_salary, 8_500_000)  // Cek: row.desired_salary sama dengan 8_500_000
  assert.equal(row.current_ctc, 6_000_000)  // Cek: row.current_ctc sama dengan 6_000_000
  assert.equal(row.notice_period, 14)  // Cek: row.notice_period sama dengan 14
})

// STATUS UAT-051: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/automation-settings.test.ts, tests/notice-period-zero.test.ts) | E2E BELUM
test('PUT /settings: masa pemberitahuan 0 tersimpan sebagai 0 (bisa langsung); kosong atau null menjadi null; gaji 0 tetap null', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji

  // Kirim nol semua
  await put(app, { desired_salary: 0, current_ctc: 0, notice_period: 0 })
  // Baris tersimpan
  let row = store.tables.user_automation_settings[0]
  assert.equal(row.notice_period, 0)  // Cek: row.notice_period sama dengan 0
  assert.equal(row.desired_salary, null)  // Cek: row.desired_salary sama dengan null
  assert.equal(row.current_ctc, null)  // Cek: row.current_ctc sama dengan null

  // Kirim null
  await put(app, { notice_period: null })
  // Baris tersimpan
  row = store.tables.user_automation_settings[0]
  assert.equal(row.notice_period, null)  // Cek: row.notice_period sama dengan null

  // Kirim string '0'
  await put(app, { notice_period: '0' })
  // Baris tersimpan
  row = store.tables.user_automation_settings[0]
  assert.equal(row.notice_period, 0)  // Cek: row.notice_period sama dengan 0

  // Kirim string kosong
  await put(app, { notice_period: '' })
  // Baris tersimpan
  row = store.tables.user_automation_settings[0]
  assert.equal(row.notice_period, null)  // Cek: row.notice_period sama dengan null
})

// Tes: coerceSettingsNumber mengubah kosong, null, NaN, Infinity, 0, negatif, dan teks menjadi null
test('coerceSettingsNumber: kosong, null, NaN, Infinity, 0, negatif, teks bukan angka: null', () => {
  // Daftar nilai tak sah
  for (const v of ['', '  ', null, undefined, Number.NaN, Infinity, 0, -5, 'abc', {}, [], true]) {
    assert.equal(coerceSettingsNumber(v), null, String(v))  // Cek: coerceSettingsNumber(v) sama dengan null
  }
  assert.equal(coerceSettingsNumber(12), 12)  // Cek: coerceSettingsNumber(12) sama dengan 12
  assert.equal(coerceSettingsNumber(' 7.5 '), 7.5)  // Cek: coerceSettingsNumber(' 7.5 ') sama dengan 7.5
})

// Tes: sanitizeSettingsPatch memaksa tipe kolom; boolean dan daftar salah bentuk dibuang
test('sanitizeSettingsPatch: tipe dipaksa ke kolom; boolean dan daftar yang salah bentuk dibuang', () => {
  // Patch campur tipe benar dan salah
  const patch = sanitizeSettingsPatch({
    // Teks tetap teks
    first_name: 'A',
    // Angka diubah menjadi teks
    phone_number: 628123,
    // Objek untuk kolom teks: dibuang
    cover_letter: { x: 1 },
    // String untuk boolean: dibuang
    easy_apply_only: 'true',
    // Boolean sah dipertahankan
    pause_before_submit: false,
    // Daftar dibersihkan: spasi dipangkas, kosong dan angka dibuang
    search_keywords: ['  data ', '', 'analis', 5],
    // Teks dipecah menjadi daftar
    blacklist_words: 'a, b ,,c',
    // Objek untuk daftar: dibuang
    work_type_filter: { bukan: 'daftar' },
    // Boolean sah
    extension_auto_use: true,
  })
  // Hasil yang diharapkan
  assert.deepEqual(patch, {
    first_name: 'A',
    phone_number: '628123',
    pause_before_submit: false,
    search_keywords: ['data', 'analis'],
    blacklist_words: ['a', 'b', 'c'],
    extension_auto_use: true,
  })
})

// Tes: badan permintaan bukan objek menghasilkan patch kosong
test('sanitizeSettingsPatch: badan bukan objek menghasilkan patch kosong', () => {
  // Berbagai masukan tidak sah
  for (const body of [null, undefined, 'x', 5, [], [{ first_name: 'A' }]]) {
    assert.deepEqual(sanitizeSettingsPatch(body), {})  // Cek: sanitizeSettingsPatch(body) berisi sama persis dengan {}
  }
})

// Tes: daftar putih kolom tidak memuat id, user_id, created_at, updated_at
test('daftar putih tidak memuat id, user_id, created_at, updated_at', () => {
  // Untuk tiap kolom yang terlarang
  for (const col of ['id', 'user_id', 'created_at', 'updated_at']) {
    assert.equal(EDITABLE_SETTINGS_COLUMNS.includes(col), false, col)  // Cek: EDITABLE_SETTINGS_COLUMNS.includes(col) sama dengan false
  }
  assert.ok(EDITABLE_SETTINGS_COLUMNS.includes('extension_auto_use'))  // Cek: EDITABLE_SETTINGS_COLUMNS.includes('extension_auto_use') bernilai benar
})

// Tes: sebelum migrasi (kolom extension_auto_use belum ada) simpan diulang tanpa kolom itu
test('PUT /settings: sebelum migrasi (kolom extension_auto_use belum ada) simpan diulang tanpa kolom itu', async () => {
  // Database meniru skema lama
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    // Satu baris pengguna
    { user_automation_settings: [{ id: 'row-a', user_id: USER_ID, first_name: 'Budi' }] },
    // Kolom yang belum ada di skema
    { missingColumns: { user_automation_settings: ['extension_auto_use'] } }
  )
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji

  // Kirim kolom lama dan baru
  const res = await put(app, { first_name: 'Dimas', extension_auto_use: true })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.user_automation_settings[0].first_name, 'Dimas')  // Cek: store.tables.user_automation_settings[0].first_name sama dengan 'Dimas'
  assert.equal('extension_auto_use' in store.tables.user_automation_settings[0], false)  // Cek: 'extension_auto_use' in store.tables.user_automation_settings[0] sama dengan false
  // GET tetap menjawab false untuk kolom yang belum ada.
  const got = await app.inject({ method: 'GET', url: '/api/automation/settings' })
  assert.equal(got.statusCode, 200)  // Cek: got.statusCode sama dengan 200
  assert.equal(got.json().extension_auto_use, false)  // Cek: got.json().extension_auto_use sama dengan false
})

// Tes: sesudah migrasi extension_auto_use tersimpan
test('PUT /settings: sesudah migrasi extension_auto_use tersimpan', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [{ id: 'row-a', user_id: USER_ID }] })  // Siapkan database palsu di memori
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji
  // Kirim extension_auto_use
  const res = await put(app, { extension_auto_use: true })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  assert.equal(store.tables.user_automation_settings[0].extension_auto_use, true)  // Cek: store.tables.user_automation_settings[0].extension_auto_use sama dengan true
  assert.equal(res.json().extension_auto_use, true)  // Cek: res.json().extension_auto_use sama dengan true
})

// Tes: galat database tidak sampai ke klien; jawaban pesan umum Indonesia dengan kode
test('PUT /settings: galat database tidak sampai ke klien (pesan umum Indonesia + kode)', async () => {
  // Database yang gagal
  const store = makeExtensionTestDb(  // Siapkan database palsu di memori
    {},
    // Tabel gagal dengan galat izin Postgres
    { failTables: { user_automation_settings: { code: '42501', message: 'permission denied for table user_automation_settings (secret detail)' } } }
  )
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji
  // Kirim pengaturan
  const res = await put(app, { first_name: 'A' })
  assert.equal(res.statusCode, 500)  // Cek: res.statusCode sama dengan 500
  // Isi respons: pesan umum dan kode settings_save_failed
  assert.deepEqual(res.json(), { error: 'Pengaturan belum bisa disimpan. Coba lagi.', code: 'settings_save_failed' })
  assert.doesNotMatch(res.body, /permission denied|secret detail|42501/)  // Cek: res.body tidak cocok dengan pola /permission denied|secret detail|42501/

  const got = await app.inject({ method: 'GET', url: '/api/automation/settings' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
  assert.equal(got.statusCode, 500)  // Cek: got.statusCode sama dengan 500
  assert.equal(got.json().code, 'settings_load_failed')  // Cek: got.json().code sama dengan 'settings_load_failed'
  assert.doesNotMatch(got.body, /permission denied|secret detail/)  // Cek: got.body tidak cocok dengan pola /permission denied|secret detail/
})

// Tes: PUT tanpa login dijawab 401 dan tidak menulis
test('PUT /settings tanpa login: 401, tidak menulis', async () => {
  const store = makeExtensionTestDb({ user_automation_settings: [] })  // Siapkan database palsu di memori
  const app = await buildApp(store.db, null)  // Bangun aplikasi Fastify uji
  // Kirim tanpa login
  const res = await put(app, { first_name: 'A' })
  assert.equal(res.statusCode, 401)  // Cek: res.statusCode sama dengan 401
  assert.equal(store.tables.user_automation_settings.length, 0)  // Cek: store.tables.user_automation_settings.length sama dengan 0
})

// Tes: POST /search dengan kata kunci dan profil kosong dijawab 400 berpesan Indonesia; galat lain tetap 500
test('POST /search: kata kunci kosong dan profil kosong dijawab 400 berpesan Indonesia, galat lain tetap 500', async () => {
  // Pembantu: jalankan route dengan service palsu
  const run = async (service: any) => {
    // Aplikasi Fastify
    const app = Fastify()
    // Pengganti middleware auth
    app.addHook('preHandler', async (req) => {
      ;(req as any).user = { id: USER_ID }  // Ganti req.user dengan versi palsu (mock)
    })
    // Daftarkan route dengan service palsu
    await app.register(automationRoutes, { prefix: '/api/automation', db: makeExtensionTestDb().db, service })
    // Kirim pencarian kosong
    return app.inject({ method: 'POST', url: '/api/automation/search', payload: {} })
  }
  // Service melempar SearchInputError
  const missing = await run({ searchJobs: async () => { throw new SearchInputError(KEYWORDS_REQUIRED_MESSAGE, 'keywords_required') } })
  assert.equal(missing.statusCode, 400)  // Cek: missing.statusCode sama dengan 400
  // Cek isi respons 400
  assert.deepEqual(missing.json(), { error: KEYWORDS_REQUIRED_MESSAGE, code: 'keywords_required' })

  // Service melempar galat biasa
  const broken = await run({ searchJobs: async () => { throw new Error('boom') } })
  assert.equal(broken.statusCode, 500)  // Cek: broken.statusCode sama dengan 500
})

// STATUS REQ-053: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS | E2E BELUM
test('PUT /settings: cache konteks perencana ekstensi dibuang, jadi data pribadi baru langsung terpakai (REQ-053)', async () => {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    // Lowongan di cache planner
    jobs: [{ id: 'job-cache', title: 'QA Intern', company: 'Contoh' }],
    // Profil
    profiles: [{ id: USER_ID, full_name: 'Uji' }],
    // Pengaturan lama
    user_automation_settings: [{ user_id: USER_ID, current_city: 'Jakarta' }],
  })
  const app = await buildApp(store.db)  // Bangun aplikasi Fastify uji
  // Planner asli
  const planner: any = new ExtensionPlanner()
  // Muat konteks sebelum perubahan
  const before = await planner.loadContext(store.db, USER_ID, 'job-cache', false)
  assert.equal(before.settings?.current_city, 'Jakarta')  // Cek: before.settings?.current_city sama dengan 'Jakarta'
  // Ubah kota lewat PUT
  const res = await put(app, { current_city: 'Yogyakarta' })
  assert.equal(res.statusCode, 200)  // Cek: res.statusCode sama dengan 200
  // Muat konteks sesudah perubahan (cache harus sudah dibuang)
  const after = await planner.loadContext(store.db, USER_ID, 'job-cache', false)
  assert.equal(await planner.loadContext(store.db, USER_ID, 'job-cache', false), after, 'tanpa perubahan, cache tetap dipakai')  // Cek: await planner.loadContext(store.db, USER_ID, 'job-cache', false) sama dengan after (tanpa perubahan, cache tetap dipakai)
  assert.notEqual(after, before, 'tanpa invalidasi, konteks lama dari cache 90 detik dipakai lagi')  // Cek: after tidak sama dengan before (tanpa invalidasi, konteks lama dari cache 90 detik dipakai lagi)
  assert.equal(after.settings?.current_city, 'Yogyakarta')  // Cek: after.settings?.current_city sama dengan 'Yogyakarta'
})
