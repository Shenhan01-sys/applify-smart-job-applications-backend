// Tes unit untuk services/extension-token.ts (isExtensionOriginAllowed) dan services/deploy-config.ts (shouldEnableApiDocs).
// Jenis: unit + satu cek teks pada api/index.ts. Jalankan: npx tsx --test tests/u2b11-cors-and-docs.test.ts
// Padanan Laravel: tes konfigurasi CORS (config/cors.php) dan middleware yang menutup /docs di produksi.
// Env dioper sebagai objek biasa, jadi tidak perlu mengubah process.env asli.
import test from 'node:test'
import assert from 'node:assert/strict'  // strict assertions
import { readFileSync } from 'node:fs'  // readFileSync: dipakai untuk membaca source api/index.ts sebagai teks
import { isExtensionOriginAllowed } from '../services/extension-token.js'  // penentu apakah origin ekstensi Chrome boleh memanggil API
import { shouldEnableApiDocs } from '../services/deploy-config.js'  // penentu apakah halaman dokumentasi API dinyalakan

// Perilaku: di staging/preview/Railway tanpa daftar origin, wildcard ekstensi ditolak agar origin sembarangan tidak bisa memakai API.
test('U2B-11 CORS backend: menolak wildcard ekstensi pada staging/preview/Railway bila EXTENSION_ORIGINS kosong', () => {
  const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'  // ID ekstensi palsu hanya untuk tes
  assert.equal(isExtensionOriginAllowed(origin, { NODE_ENV: 'staging' }), false)  // staging: ditolak
  assert.equal(isExtensionOriginAllowed(origin, { NODE_ENV: 'preview' }), false)  // preview: ditolak
  assert.equal(isExtensionOriginAllowed(origin, { NODE_ENV: 'development', RAILWAY_ENVIRONMENT: 'staging' }), false)  // Railway staging walau NODE_ENV development: ditolak
  assert.equal(isExtensionOriginAllowed(origin, { RAILWAY_SERVICE_ID: 'svc-123' }), false)  // ada ID layanan Railway: ditolak
  assert.equal(isExtensionOriginAllowed(origin, { VERCEL_ENV: 'preview' }), false)  // Vercel preview: ditolak
  // Eksplisit opt-in untuk dev lokal
  assert.equal(isExtensionOriginAllowed(origin, { NODE_ENV: 'staging', ALLOW_DEV_EXTENSION_ORIGINS: 'true' }), true)  // ALLOW_DEV_EXTENSION_ORIGINS=true membuka kembali (opt-in dev lokal)
  // Daftar eksplisit tetap menang di lingkungan mana pun
  assert.equal(  // origin ada di EXTENSION_ORIGINS: diizinkan (daftar eksplisit selalu menang)
    isExtensionOriginAllowed(origin, { NODE_ENV: 'staging', RAILWAY_ENVIRONMENT: 'staging', EXTENSION_ORIGINS: origin }),
    true
  )
})

// Perilaku: halaman /docs mati di produksi secara bawaan agar peta endpoint tidak terbuka untuk umum.
test('BS-08 gating /docs: nonaktif di produksi secara bawaan, aktif hanya bila ENABLE_API_DOCS=true atau non-produksi', () => {
  assert.equal(shouldEnableApiDocs({ NODE_ENV: 'production' }), false)  // produksi bawaan: mati
  assert.equal(shouldEnableApiDocs({ NODE_ENV: 'production', ENABLE_API_DOCS: 'true' }), true)  // produksi + ENABLE_API_DOCS=true: hidup
  assert.equal(shouldEnableApiDocs({ NODE_ENV: 'development' }), true)  // non-produksi: hidup
  assert.equal(shouldEnableApiDocs({ NODE_ENV: 'development', ENABLE_API_DOCS: 'false' }), false)  // non-produksi tapi dimatikan eksplisit: mati

  const indexSrc = readFileSync(new URL('../api/index.ts', import.meta.url), 'utf8')  // baca source entry API sebagai teks
  assert.match(indexSrc, /shouldEnableApiDocs\(process\.env\)/)  // entry API memang memakai fungsi gating tersebut (bukan nilai tetap)
})
