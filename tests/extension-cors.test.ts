// Tes integrasi untuk CORS rute ekstensi (api/routes/extension, buildCorsOptions): preflight dari origin ekstensi resmi diterima di semua rute baru, origin lain tidak, dan header Content-Disposition diekspos untuk unduhan berkas.
// Aturan: EXTENSION_ORIGINS bila diisi mengunci ke satu ID ekstensi; di production origin sembarang ditolak. Dites lewat app.inject (permintaan OPTIONS palsu, tanpa jaringan). Padanan Laravel: tes config/cors.php. Jalankan: npx tsx --test tests/extension-cors.test.ts
import test from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import Fastify from 'fastify'  // Impor Fastify dari fastify
import cors from '@fastify/cors'  // Impor cors dari @fastify/cors
import { extensionRoutes } from '../api/routes/extension.js'  // Impor extensionRoutes dari ../api/routes/extension.js
import { buildCorsOptions } from '../services/cors-options.js'  // Impor buildCorsOptions dari ../services/cors-options.js
import { ENV, makeExtensionTestDb, USER_ID } from './extension-test-db.js'  // Impor ENV, makeExtensionTestDb, USER_ID dari ./extension-test-db.js

const NOW = new Date('2026-11-24T05:00:00Z')  // Waktu acuan tetap
const APPROVAL = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1'  // Konstanta data uji APPROVAL
const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'  // Konstanta data uji EXT_ORIGIN
const OTHER_EXT_ORIGIN = 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba'  // Konstanta data uji OTHER_EXT_ORIGIN
const WEB_ORIGIN = 'https://applify.example'  // Konstanta data uji WEB_ORIGIN
const ROUTES = [  // Daftar rute ekstensi yang dites preflight-nya
  { method: 'GET', url: `/api/extension/documents/${APPROVAL}/resume` },  // Baris data uji
  { method: 'POST', url: '/api/extension/answers' },  // Baris data uji
  { method: 'POST', url: '/api/extension/plan-form' },
  { method: 'POST', url: '/api/extension/report-run' },
]

// Membangun aplikasi Fastify dengan plugin CORS dan route ekstensi
async function build(corsEnv: Record<string, string | undefined>) {
  const store = makeExtensionTestDb({  // Siapkan database palsu di memori
    approval_requests: [{ id: APPROVAL, user_id: USER_ID, job_id: 'job-1', status: 'approved', expires_at: '2026-11-24T12:00:00Z', cover_letter: 'Halo' }],
    profiles: [{ id: USER_ID, full_name: 'Budi' }],
  })
  const app = Fastify()  // Aplikasi Fastify
  await app.register(cors, buildCorsOptions([WEB_ORIGIN], corsEnv))  // Daftarkan CORS dengan origin web dan env uji
  await app.register(extensionRoutes, {  // Daftarkan route ekstensi
    prefix: '/api/extension',
    db: store.db,
    env: ENV,
    now: () => NOW.getTime(),
    authenticatePrimary: async (req: any) => {
      req.user = { id: USER_ID }
    },
  })
  const token = (await app.inject({ method: 'POST', url: '/api/extension/token' })).json().token as string  // Token ekstensi
  return { app, token }
}

// Pembantu: kirim preflight OPTIONS ke satu rute dari origin tertentu
const preflight = (app: Awaited<ReturnType<typeof build>>['app'], route: (typeof ROUTES)[number], origin: string) =>
  app.inject({
    method: 'OPTIONS',
    url: route.url,
    headers: { origin, 'access-control-request-method': route.method, 'access-control-request-headers': 'authorization,content-type' },
  })

// Tes: origin ekstensi resmi lolos preflight di semua rute baru (berkas, jawaban, dan lainnya)
test('CORS rute ekstensi baru: origin ekstensi resmi lolos preflight di semua rute (berkas, jawaban, rencana, laporan)', async () => {
  const { app } = await build({})  // Siapkan
  for (const route of ROUTES) {  // Untuk tiap rute
    const res = await preflight(app, route, EXT_ORIGIN)  // Kirim preflight
    assert.equal(res.statusCode, 204, route.url)  // Cek: res.statusCode sama dengan 204
    assert.equal(res.headers['access-control-allow-origin'], EXT_ORIGIN, route.url)  // Cek: res.headers['access-control-allow-origin'] sama dengan EXT_ORIGIN
    assert.match(String(res.headers['access-control-allow-headers']), /authorization/i, route.url)  // Cek: String(res.headers['access-control-allow-headers']) cocok dengan pola /authorization/i
  }
})

// Tes: aturan EXTENSION_ORIGINS dipakai untuk rute baru; ID lain dan origin web asing tidak diberi izin
test('CORS: aturan EXTENSION_ORIGINS dipakai untuk rute baru (ID lain dan origin web asing tidak diberi izin), produksi tanpa daftar menolak semua', async () => {
  const pinned = await build({ EXTENSION_ORIGINS: EXT_ORIGIN })  // Dikunci ke satu ekstensi
  for (const route of ROUTES) {  // Untuk tiap rute
    assert.equal((await preflight(pinned.app, route, EXT_ORIGIN)).headers['access-control-allow-origin'], EXT_ORIGIN, route.url)
    assert.equal((await preflight(pinned.app, route, OTHER_EXT_ORIGIN)).headers['access-control-allow-origin'], undefined, route.url)
    assert.equal((await preflight(pinned.app, route, 'https://evil.example')).headers['access-control-allow-origin'], undefined, route.url)
    assert.equal((await preflight(pinned.app, route, WEB_ORIGIN)).headers['access-control-allow-origin'], WEB_ORIGIN, 'origin web sah tetap jalan')  // Cek: origin web sah tetap jalan
  }
  const prod = await build({ NODE_ENV: 'production' })  // Mode production
  for (const route of ROUTES) {  // Untuk tiap rute
    assert.equal((await preflight(prod.app, route, EXT_ORIGIN)).headers['access-control-allow-origin'], undefined, route.url)
  }
})

// Tes: respons berkas dari origin ekstensi mengekspos Content-Disposition agar nama berkas terbaca
test('CORS: respons berkas dari origin ekstensi mengekspos Content-Disposition (nama berkas dapat dibaca); origin lain tidak mendapat izin', async () => {
  const { app, token } = await build({ EXTENSION_ORIGINS: EXT_ORIGIN })  // Siapkan
  const ok = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',
    url: `/api/extension/documents/${APPROVAL}/cover_letter`,
    headers: { origin: EXT_ORIGIN, authorization: `Bearer ${token}` },
  })
  assert.equal(ok.statusCode, 200)  // Cek: ok.statusCode sama dengan 200
  assert.equal(ok.headers['access-control-allow-origin'], EXT_ORIGIN)  // Cek: ok.headers['access-control-allow-origin'] sama dengan EXT_ORIGIN
  assert.match(String(ok.headers['access-control-expose-headers']), /Content-Disposition/i)
  assert.match(String(ok.headers['access-control-expose-headers']), /Retry-After/i)  // Cek: String(ok.headers['access-control-expose-headers']) cocok dengan pola /Retry-After/i
  assert.match(String(ok.headers['content-disposition']), /^attachment; filename="/)  // Cek: String(ok.headers['content-disposition']) cocok dengan pola /^attachment; filename="/

  const foreign = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    method: 'GET',
    url: `/api/extension/documents/${APPROVAL}/cover_letter`,
    headers: { origin: OTHER_EXT_ORIGIN, authorization: `Bearer ${token}` },
  })
  assert.equal(foreign.headers['access-control-allow-origin'], undefined)  // Cek: foreign.headers['access-control-allow-origin'] sama dengan undefined
})
