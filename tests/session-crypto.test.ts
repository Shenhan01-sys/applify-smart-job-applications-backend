// Tes untuk services/session-crypto.ts dan rute sesi platform (api/routes/sessions.ts, linkedin-session.ts): enkripsi cookie sesi gagal tertutup.
// Jenis: unit (fungsi enkripsi) + integrasi ringan (Fastify app.inject dengan database palsu FakeDb), tanpa jaringan. Jalankan: npx tsx --test tests/session-crypto.test.ts
// Konsep: cookie login platform disimpan terenkripsi AES-256-GCM (format v2); tanpa kunci yang sah server menolak menyimpan atau membaca sesi (503), bukan memakai kunci bawaan yang lemah.
// Padanan Laravel: Crypt::encryptString() dengan APP_KEY; di sini kuncinya SESSION_ENCRYPTION_KEY dan format lama (CryptoJS) tetap bisa dibaca.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat
import crypto from 'node:crypto'  // pembuat byte acak untuk kunci uji
import Fastify, { type FastifyInstance } from 'fastify'  // Fastify dan tipe instansinya
import CryptoJS from 'crypto-js'  // library enkripsi format lama (v1)
import { FakeDb } from './helpers/fakeDb.ts'  // database palsu di memori
// Hal yang diuji dari service enkripsi:
import {
  MIN_SESSION_KEY_LENGTH,  // panjang kunci minimal (32)
  SessionDecryptError,  // galat saat dekripsi gagal
  SessionKeyConfigError,  // galat konfigurasi kunci
  decryptSession,  // dekripsi sesi
  encryptSession,  // enkripsi sesi
  requireSessionKey,  // wajib punya kunci sah, atau melempar
  sessionKeyProblem,  // pesan masalah kunci (null bila sah)
} from '../services/session-crypto.ts'
import { sessionRoutes } from '../api/routes/sessions.ts'  // rute sesi platform
import { linkedinSessionRoutes } from '../api/routes/linkedin-session.ts'  // rute sesi LinkedIn (impor dan verifikasi)
import { sessionManagerService } from '../services/session-manager.service.ts'  // manajer sesi (diberi database palsu)

/**
 * Enkripsi sesi platform gagal tertutup: tanpa SESSION_ENCRYPTION_KEY yang sah tidak ada kunci bawaan, sesi tidak
 * disimpan dan tidak dibaca. Kunci di tes dibuat acak per proses (tidak ada kunci sungguhan, tidak ada jaringan).
 */

const randomKey = () => crypto.randomBytes(32).toString('base64') // 44 karakter
const GOOD = randomKey()  // kunci yang sah
const OTHER = randomKey()  // kunci lain untuk uji salah kunci
const env = (key?: string) => ({ SESSION_ENCRYPTION_KEY: key })  // pembantu: bentuk env palsu berisi kunci
const SESSION = { cookies: { li_at: 'AQED-contoh-bukan-cookie-asli', JSESSIONID: 'ajax:123' }, userAgent: 'UA uji' }  // sesi uji berisi cookie palsu

// ---- sessionKeyProblem / requireSessionKey -----------------------------------------------------------------

// Perilaku: kunci kosong, spasi, atau tidak ada dianggap masalah konfigurasi; pesan menyebut cara membuat kunci.
test('kunci kosong, spasi, atau tidak ada = masalah konfigurasi; pesan menyebut variabelnya dan cara memperbaiki', () => {
  for (const v of [undefined, '', '   ']) {  // tiga bentuk kunci tidak sah
    const p = sessionKeyProblem(env(v))  // ambil pesan masalah
    assert.match(p!, /SESSION_ENCRYPTION_KEY belum diisi/)  // pesan menyebut variabel belum diisi
    assert.match(p!, /openssl rand -base64 32/)  // pesan menyebut perintah pembuat kunci
  }
})

// Perilaku: kunci kurang dari 32 karakter ditolak, tepat 32 diterima.
test(`kunci kurang dari ${MIN_SESSION_KEY_LENGTH} karakter ditolak, tepat ${MIN_SESSION_KEY_LENGTH} diterima`, () => {
  const short = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P' // 31
  assert.equal(short.length, MIN_SESSION_KEY_LENGTH - 1)  // panjangnya tepat batas minus satu
  assert.match(sessionKeyProblem(env(short))!, /kurang dari 32 karakter/)  // ditolak dengan pesan panjang
  assert.equal(sessionKeyProblem(env(short + 'Q')), null)  // ditambah satu karakter lolos (null)
})

// Perilaku: nilai contoh dari contoh env, skrip bootstrap, dan kunci bawaan lama ditolak walau panjangnya cukup.
test('nilai contoh dari .env.example, aws-bootstrap.sh, dan kunci bawaan lama ditolak walau panjangnya cukup', () => {
  for (const v of [  // nilai contoh yang pernah beredar
    'your-32-character-encryption-key-here!!',
    'change-me-32-characters-key!!-tambahan-agar-panjang',
    'applify-default-key-change-me-applify-default-key',
  ]) {
    assert.ok(v.length >= MIN_SESSION_KEY_LENGTH, v)  // panjangnya cukup
    assert.match(sessionKeyProblem(env(v))!, /nilai contoh|\.env\.example/, v)  // tetap ditolak sebagai nilai contoh
  }
})

// Perilaku: pesan galat tidak memuat nilai kunci, juga untuk kunci yang terlalu pendek.
test('pesan galat tidak memuat nilai kunci, juga untuk kunci yang terlalu pendek', () => {
  const secret = 'rahasia-pendek-abc'  // kunci pendek rahasia
  const p = sessionKeyProblem(env(secret))!  // ambil pesan
  assert.ok(!p.includes(secret))  // nilai kunci tidak ada di pesan
  assert.throws(() => requireSessionKey(env(secret)), (e: any) => e instanceof SessionKeyConfigError && !e.message.includes(secret))  // requireSessionKey melempar galat konfigurasi
})

// Perilaku: requireSessionKey mengembalikan kunci sah apa adanya, spasi tepi dipangkas.
test('requireSessionKey: kunci sah dikembalikan apa adanya (tanpa spasi tepi)', () => {
  assert.equal(requireSessionKey(env(`  ${GOOD}\n`)), GOOD)  // kunci berspasi dan baris baru
})

// ---- encryptSession / decryptSession -----------------------------------------------------------------------

// Perilaku: tanpa kunci yang sah tidak ada yang dienkripsi atau didekripsi (tidak ada kunci bawaan diam-diam).
test('tanpa kunci yang sah: tidak ada yang dienkripsi atau didekripsi (tidak ada kunci bawaan)', () => {
  const blob = encryptSession(SESSION, env(GOOD))  // blob sah dibuat dengan kunci baik
  for (const v of [undefined, '', 'k9x2']) {  // tiga kunci buruk
    assert.throws(() => encryptSession(SESSION, env(v)), SessionKeyConfigError)  // enkripsi melempar
    assert.throws(() => decryptSession(blob, env(v)), SessionKeyConfigError)  // dekripsi melempar
  }
})

// Perilaku: bolak-balik format v2 AES-256-GCM; IV acak sehingga dua enkripsi berbeda; isi asli tidak terbaca.
test('bolak-balik: v2 AES-256-GCM, IV acak (dua enkripsi berbeda), isi tidak terbaca di hasil', () => {
  const a = encryptSession(SESSION, env(GOOD))  // enkripsi pertama
  const b = encryptSession(SESSION, env(GOOD))  // enkripsi kedua
  assert.ok(a.startsWith('v2:'))  // berawalan v2
  assert.notEqual(a, b)  // hasil berbeda (IV acak)
  assert.ok(!a.includes('AQED'))  // cookie asli tidak terlihat
  assert.deepEqual(decryptSession(a, env(GOOD)), SESSION)  // dekripsi pertama kembali ke asal
  assert.deepEqual(decryptSession(b, env(GOOD)), SESSION)  // dekripsi kedua kembali ke asal
})

// Perilaku: kunci lain tidak bisa membaca; data yang diubah satu bit ditolak oleh GCM.
test('kunci lain tidak bisa membaca; data yang diubah satu bit ditolak oleh GCM', () => {
  const blob = encryptSession(SESSION, env(GOOD))  // enkripsi dengan kunci baik
  assert.throws(() => decryptSession(blob, env(OTHER)), SessionDecryptError)  // kunci lain gagal

  const raw = Buffer.from(blob.slice(3), 'base64')  // ambil byte mentah
  raw[raw.length - 1] ^= 1  // balik satu bit terakhir
  assert.throws(() => decryptSession('v2:' + raw.toString('base64'), env(GOOD)), SessionDecryptError)  // data rusak ditolak
  assert.throws(() => decryptSession('v2:AAAA', env(GOOD)), SessionDecryptError)  // blob terlalu pendek ditolak
  assert.throws(() => decryptSession('', env(GOOD)), SessionDecryptError)  // string kosong ditolak
  assert.throws(() => decryptSession(null, env(GOOD)), SessionDecryptError)  // null ditolak
})

// Perilaku: format lama (CryptoJS) dengan kunci yang sedang dikonfigurasi masih terbaca; kunci bawaan lama tidak lagi diterima.
test('format lama (CryptoJS) dengan kunci yang sedang dikonfigurasi masih terbaca; yang memakai kunci bawaan lama tidak', () => {
  const legacy = CryptoJS.AES.encrypt(JSON.stringify(SESSION), GOOD).toString()  // data format lama
  assert.deepEqual(decryptSession(legacy, env(GOOD)), SESSION)  // terbaca

  // Sesi lama yang dienkripsi dengan kunci bawaan yang dulu tertulis di kode (kini publik) tidak bisa dibuka lagi.
  const oldDefaultKey = 'applify-default-key-change-me'  // kunci bawaan lama
  const underDefault = CryptoJS.AES.encrypt(JSON.stringify(SESSION), oldDefaultKey).toString()  // data yang dienkripsi dengan kunci lama
  assert.throws(() => decryptSession(underDefault, env(GOOD)), SessionDecryptError)  // tidak terbaca dengan kunci baru
  assert.throws(() => decryptSession(underDefault, env(oldDefaultKey)), SessionKeyConfigError)  // kunci lama ditolak sebagai konfigurasi
})

// ---- Rute /api/sessions ------------------------------------------------------------------------------------

let app: FastifyInstance  // aplikasi Fastify yang dibangun ulang tiap test
let db: FakeDb  // database palsu
const savedKey = process.env.SESSION_ENCRYPTION_KEY  // simpan kunci env asli untuk dipulihkan
const setKey = (v?: string) => {  // pembantu: set atau hapus env kunci
  if (v === undefined) delete process.env.SESSION_ENCRYPTION_KEY  // hapus bila undefined
  else process.env.SESSION_ENCRYPTION_KEY = v  // set bila ada nilai
}

// Pembantu: bangun aplikasi dengan pengguna palsu u1 dan dua kelompok rute.
async function build() {
  app = Fastify()  // aplikasi baru
  app.addHook('preHandler', async (req) => {  // pengait sebelum handler
    ;(req as any).user = { id: 'u1' }  // pengguna login palsu
  })
  await app.register(sessionRoutes, { prefix: '/api/sessions', db: db as any })  // rute sesi platform
  await app.register(linkedinSessionRoutes, { prefix: '/api/linkedin', db: db as any })  // rute LinkedIn
}

// setUp tiap test: database palsu kosong dan manajer sesi memakainya.
beforeEach(() => {
  db = new FakeDb({})  // database kosong
  ;(sessionManagerService as any).client = db  // suntik database palsu
})
// tearDown tiap test: pulihkan env, lepas database palsu, tutup aplikasi.
afterEach(async () => {
  setKey(savedKey)  // pulihkan kunci env
  ;(sessionManagerService as any).client = undefined  // lepas database palsu
  await app?.close()  // tutup aplikasi
})

// Pembantu: kirim POST simpan sesi LinkedIn dengan payload bawaan.
const postSession = (payload: any = { session_data: SESSION, expires_at: '2999-01-01T00:00:00.000Z' }) =>
  app.inject({ method: 'POST', url: '/api/sessions/linkedin', payload })  // permintaan tanpa port

// Perilaku: POST sesi tanpa kunci, dengan kunci pendek, atau nilai contoh dijawab 503 dan tidak menyimpan apa pun.
test('POST /api/sessions/:platform tanpa kunci, dengan kunci pendek, atau nilai contoh: 503 dan tidak ada yang disimpan', async () => {
  await build()  // bangun aplikasi
  for (const v of [undefined, 'k9x2-tidak-ada-di-pesan', 'your-32-character-encryption-key-here!!']) {  // tiga kunci tidak sah
    setKey(v)  // set env
    const res = await postSession()  // kirim sesi
    assert.equal(res.statusCode, 503, String(v))  // 503 Service Unavailable
    assert.equal(res.json().code, 'session_encryption_not_configured')  // kode galat khusus
    assert.match(res.json().error, /SESSION_ENCRYPTION_KEY/)  // pesan menyebut variabel kunci
    if (v) assert.ok(!res.body.includes(v))  // nilai kunci tidak bocor di balasan
  }
  assert.equal(db.rows('platform_sessions').length, 0)  // tidak ada baris tersimpan
})

// Perilaku: dengan kunci sah sesi tersimpan terenkripsi (v2), balasan tidak memantulkan data, dan endpoint baca tidak ada.
test('POST dengan kunci sah: tersimpan terenkripsi (v2), respons tidak memantulkan session_data, dan GET /:platform/data sudah dihapus (404)', async () => {
  setKey(GOOD)  // kunci sah
  await build()  // bangun aplikasi
  const saved = await postSession()  // simpan sesi
  assert.equal(saved.statusCode, 200)  // 200 OK
  assert.equal('session_data' in saved.json(), false, 'ciphertext tidak boleh dipantulkan di respons HTTP')  // balasan tanpa session_data

  const stored = db.rows('platform_sessions')[0]  // baris yang tersimpan
  assert.ok(stored.session_data.encrypted.startsWith('v2:'))  // data tersimpan berawalan v2
  assert.ok(!JSON.stringify(stored).includes('AQED'))  // cookie asli tidak ada
  assert.deepEqual(decryptSession(stored.session_data.encrypted, env(GOOD)), SESSION)  // bisa didekripsi balik ke asal

  // F-01: endpoint mati GET /:platform/data tidak lagi ada sehingga cookie plaintext tidak pernah bocor lewat HTTP.
  const leaked = await app.inject({ method: 'GET', url: '/api/sessions/linkedin/data' })  // coba baca data sesi lewat GET
  assert.equal(leaked.statusCode, 404)  // 404 (tidak ada rutenya)
})

// Perilaku: POST dan DELETE sesi menolak gmail dan platform asing; baris gmail yang ada tidak tersentuh.
test('BS-08: POST dan DELETE /api/sessions/:platform menolak gmail dan platform di luar allowlist (400 invalid_platform)', async () => {
  db = new FakeDb({  // database berisi sesi gmail
    platform_sessions: [
      { id: 'g1', user_id: 'u1', platform: 'gmail', is_active: true, session_data: { encrypted: 'oauth-token-blob' } },  // baris gmail aktif
    ],
  })
  ;(sessionManagerService as any).client = db  // suntik database
  setKey(GOOD)  // kunci sah
  await build()  // bangun aplikasi

  for (const bad of ['gmail', 'GMAIL', 'unknown', 'admin', 'google']) {  // lima nama platform tidak sah
    const postRes = await app.inject({  // coba simpan
      method: 'POST',
      url: `/api/sessions/${bad}`,
      payload: { session_data: SESSION, expires_at: '2999-01-01T00:00:00.000Z' },  // alamat dengan nama platform
    })
    assert.equal(postRes.statusCode, 400, `POST /api/sessions/${bad}`)  // 400 Bad Request
    assert.equal(postRes.json().code, 'invalid_platform')  // kode platform tidak sah

    const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${bad}` })  // coba hapus
    assert.equal(delRes.statusCode, 400, `DELETE /api/sessions/${bad}`)  // 400 Bad Request
    assert.equal(delRes.json().code, 'invalid_platform')  // kode platform tidak sah
  }

  // Baris sesi Gmail milik OAuth tetap utuh dan aktif.
  const gmailRow = db.rows('platform_sessions').find((r) => r.platform === 'gmail')!  // baris gmail yang masih ada
  assert.equal(gmailRow.is_active, true)  // tetap aktif
  assert.equal(gmailRow.session_data.encrypted, 'oauth-token-blob')  // isi tidak berubah
})

// Perilaku: POST tanpa session_data dijawab 400; daftar sesi (tanpa data) tetap jalan tanpa kunci.
test('POST tanpa session_data: 400, daftar sesi (tanpa data) tetap jalan tanpa kunci', async () => {
  setKey(GOOD)  // kunci sah
  await build()  // bangun aplikasi
  assert.equal((await postSession({ expires_at: '2999-01-01T00:00:00.000Z' })).statusCode, 400)  // tanpa session_data: 400

  db = new FakeDb({ platform_sessions: [{ user_id: 'u1', platform: 'linkedin', is_active: true, session_data: { encrypted: 'x' } }] })  // database berisi satu sesi LinkedIn
  await app.close()  // tutup aplikasi lama
  await build()  // bangun ulang
  setKey(undefined)  // hapus kunci
  const list = await app.inject({ method: 'GET', url: '/api/sessions' })  // daftar sesi
  assert.equal(list.statusCode, 200)  // tetap 200
  assert.equal(list.json().length, 1)  // satu baris
})

// ---- Rute /api/linkedin ------------------------------------------------------------------------------------

// Perilaku: impor LinkedIn tanpa kunci sah dijawab 503 sebelum menghubungi apa pun (tidak ada fetch).
test('POST /api/linkedin/import tanpa kunci sah: 503 sebelum menghubungi apa pun (tanpa panggilan HTTP ke sesi)', async () => {
  await build()  // bangun aplikasi
  const realFetch = globalThis.fetch  // simpan fetch asli
  let fetched = 0  // penghitung panggilan jaringan
  globalThis.fetch = (async () => {  // fetch palsu yang melempar
    fetched++  // hitung
    throw new Error('network must not be used')
  }) as any
  try {  // try/finally: pulihkan fetch walau gagal
    setKey(undefined)  // hapus kunci
    const res = await app.inject({ method: 'POST', url: '/api/linkedin/import', payload: { cookies: { li_at: 'x' } } })  // kirim impor
    assert.equal(res.statusCode, 503)  // 503
    assert.equal(res.json().code, 'session_encryption_not_configured')  // kode khusus
    assert.equal(fetched, 0)  // tidak ada panggilan jaringan
  } finally {
    globalThis.fetch = realFetch  // pulihkan fetch asli
  }
})

// Perilaku: verifikasi LinkedIn tanpa kunci sah 503; dengan kunci sesi terbaca; kunci berubah dianggap tidak ada sesi.
test('POST /api/linkedin/verify: tanpa kunci sah 503; dengan kunci, sesi terbaca dan valid bila ada cookie li_at', async () => {
  db = new FakeDb({ platform_sessions: [{ user_id: 'u1', platform: 'linkedin', session_data: { encrypted: encryptSession(SESSION, env(GOOD)) } }] })  // database berisi sesi terenkripsi
  ;(sessionManagerService as any).client = db  // suntik database
  await build()  // bangun aplikasi

  setKey(undefined)  // tanpa kunci
  assert.equal((await app.inject({ method: 'POST', url: '/api/linkedin/verify' })).statusCode, 503)  // harus 503

  setKey(GOOD)  // dengan kunci sah
  const ok = await app.inject({ method: 'POST', url: '/api/linkedin/verify' })  // verifikasi
  assert.equal(ok.statusCode, 200)  // 200 OK
  assert.equal(ok.json().valid, true)  // sesi valid

  setKey(OTHER) // kunci berubah: sesi tidak terbaca -> dianggap tidak ada, bukan galat
  const changed = await app.inject({ method: 'POST', url: '/api/linkedin/verify' })  // verifikasi
  assert.equal(changed.statusCode, 200)  // 200 OK
  assert.equal(changed.json().valid, false)  // tidak valid
})
