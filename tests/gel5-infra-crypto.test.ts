// Berkas tes ini menguji: services/token-crypto.js, services/security-headers.js, services/log-redact.js, services/graceful-shutdown.js. Isinya 6 skenario uji memakai node:test (padanan PHPUnit atau Pest di Laravel).
// Cara kerja: route dites lewat app.inject (permintaan HTTP palsu tanpa jaringan); sebagian tes membaca berkas sebagai teks.
// Jalankan: npx tsx --test tests/gel5-infra-crypto.test.ts
// Mock berarti objek pengganti agar tes tidak memanggil layanan sungguhan (padanan Http::fake atau Queue::fake di Laravel).
import { describe, it } from 'node:test'  // Impor describe, it dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { existsSync, readFileSync } from 'node:fs'  // Impor existsSync, readFileSync dari node:fs
import path from 'node:path'  // Impor path dari node:path
import { fileURLToPath } from 'node:url'  // Impor fileURLToPath dari node:url
import Fastify from 'fastify'  // Impor Fastify dari fastify
import { decrypt, encrypt, signState } from '../services/token-crypto.js'  // Impor decrypt, encrypt, signState dari ../services/token-crypto.js
import { DEFAULT_SECURITY_HEADERS, installSecurityHeaders, trustProxyFromEnv } from '../services/security-headers.js'  // Impor DEFAULT_SECURITY_HEADERS, installSecurityHeaders, trustPr... dari ../services/security-headers.js
import { REDACTED, serializeRequestForLog } from '../services/log-redact.js'  // Impor REDACTED, serializeRequestForLog dari ../services/log-redact.js
import { installProcessGuards } from '../services/graceful-shutdown.js'  // Impor installProcessGuards dari ../services/graceful-shutdown.js

const __dirname = path.dirname(fileURLToPath(import.meta.url))  // Panggil path.dirname

// Kelompok tes: Gelombang 5 infra & crypto hardening (-05, .1, H-08, H-16)
describe('Gelombang 5 infra & crypto hardening (BS-U4-05, BS-08.1, J5-10, J5-18, H-08, H-16)', () => {
  // Skenario uji: 05 & -08: token-crypto menolak payload < 28 byte, mendukung kunci rotasi, dan pesan galat akurat
  it('BS-U4-05 & BS-U4-08: token-crypto menolak payload < 28 byte, mendukung kunci rotasi, dan pesan galat akurat', () => {
    const prevKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY
    const prevSess = process.env.SESSION_ENCRYPTION_KEY
    const prevOld = process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS
    try {  // Blok try agar pembersihan di finally tetap jalan
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY
      delete process.env.SESSION_ENCRYPTION_KEY
      delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS
      assert.throws(() => signState({ a: 1 }), /OAUTH_TOKEN_ENCRYPTION_KEY/)

      process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'old-secret-0123456789abcdef0123456789'
      const encryptedOld = encrypt('gmail-refresh-token-v1')  // Panggil encrypt

      process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'new-secret-0123456789abcdef0123456789'
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS = 'old-secret-0123456789abcdef0123456789'
      assert.equal(decrypt(encryptedOld), 'gmail-refresh-token-v1')  // Cek: decrypt(encryptedOld) sama dengan 'gmail-refresh-token-v1'
      assert.throws(() => decrypt(Buffer.from('tiny').toString('base64')), /invalid encrypted token payload/)
    } finally {  // finally: pembersihan tetap jalan walau tes gagal
      if (prevKey === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY = prevKey
      if (prevSess === undefined) delete process.env.SESSION_ENCRYPTION_KEY
      else process.env.SESSION_ENCRYPTION_KEY = prevSess
      if (prevOld === undefined) delete process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS
      else process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS = prevOld
    }
  })

  // Skenario uji: .1 & installSecurityHeaders memasang semua header keamanan tanpa menimpa header rute
  it('BS-08.1 & J5-18: installSecurityHeaders memasang semua header keamanan tanpa menimpa header rute', async () => {
    const app = Fastify({ logger: false })  // Panggil Fastify
    installSecurityHeaders(app)
    app.get('/ping', async () => ({ ok: true }))
    app.get('/custom', async (_req, reply) => {
      reply.header('x-frame-options', 'SAMEORIGIN')
      return { ok: true }
    })

    const r1 = await app.inject({ method: 'GET', url: '/ping' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    for (const [k, v] of Object.entries(DEFAULT_SECURITY_HEADERS)) {  // Ulangi untuk tiap data uji
      assert.equal(r1.headers[k], v)  // Cek: r1.headers[k] sama dengan v
    }
    const r2 = await app.inject({ method: 'GET', url: '/custom' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(r2.headers['x-frame-options'], 'SAMEORIGIN')  // Cek: r2.headers['x-frame-options'] sama dengan 'SAMEORIGIN'
    assert.equal(r2.headers['x-content-type-options'], 'nosniff')  // Cek: r2.headers['x-content-type-options'] sama dengan 'nosniff'
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  })

  // Skenario uji: .1: trustProxyFromEnv aktif di produksi/Railway dan mematuhi TRUST_PROXY
  it('BS-08.1: trustProxyFromEnv aktif di produksi/Railway dan mematuhi TRUST_PROXY', () => {
    assert.equal(trustProxyFromEnv({ NODE_ENV: 'production' }), true)  // Cek: trustProxyFromEnv({ NODE_ENV: 'production' }) sama dengan true
    assert.equal(trustProxyFromEnv({ RAILWAY_ENVIRONMENT: 'production' }), true)  // Cek: trustProxyFromEnv({ RAILWAY_ENVIRONMENT: 'production' }) sama dengan true
    assert.equal(trustProxyFromEnv({ NODE_ENV: 'development' }), false)  // Cek: trustProxyFromEnv({ NODE_ENV: 'development' }) sama dengan false
    assert.equal(trustProxyFromEnv({ NODE_ENV: 'production', TRUST_PROXY: 'false' }), false)  // Cek: trustProxyFromEnv({ NODE_ENV: 'production', TRUST_PROXY: 'false' }) sama dengan false
    assert.equal(trustProxyFromEnv({ NODE_ENV: 'development', TRUST_PROXY: '2' }), 2)  // Cek: trustProxyFromEnv({ NODE_ENV: 'development', TRUST_PROXY: '2' }) sama dengan 2
  })

  // Skenario uji: H-16: serializeRequestForLog menyamarkan IP klien (remoteAddress)
  it('H-16: serializeRequestForLog menyamarkan IP klien (remoteAddress)', () => {
    const out = serializeRequestForLog({ method: 'GET', url: '/health', ip: '203.0.113.42', headers: {} })  // Panggil serializeRequestForLog
    assert.equal(out.remoteAddress, REDACTED)  // Cek: out.remoteAddress sama dengan REDACTED
    assert.equal(JSON.stringify(out).includes('203.0.113.42'), false)  // Cek: JSON.stringify(out).includes('203.0.113.42') sama dengan false
  })

  // Skenario uji: H-08: installProcessGuards mencatat pesan FATAL dan memanggil exit(1)
  it('H-08: installProcessGuards mencatat pesan FATAL dan memanggil exit(1)', () => {
    const handlers = new Map<string, (err: unknown) => void>()
    const logs: string[] = []
    let exitCode: number | null = null  // Variabel penampung exitCode
    installProcessGuards(
      { error: (msg) => logs.push(msg) },  // Baris data uji
      {
        on: (ev, fn) => handlers.set(ev, fn),  // Field on pada data uji
        exit: (code) => {
          exitCode = code
        },
      }
    )
    assert.ok(handlers.has('unhandledRejection'))  // Cek: handlers.has('unhandledRejection') bernilai benar
    assert.ok(handlers.has('uncaughtException'))  // Cek: handlers.has('uncaughtException') bernilai benar
    handlers.get('unhandledRejection')!(new Error('boom-db'))
    assert.equal(exitCode, 1)  // Cek: exitCode sama dengan 1
    assert.match(logs[0], /FATAL unhandledRejection: Error: boom-db/)  // Cek: logs[0] cocok dengan pola /FATAL unhandledRejection: Error: boom-db/
  })

  // Skenario uji: salinan cover-letter PDF backend dan worker identik pada seluruh isi logika
  it('J5-10: salinan cover-letter PDF backend dan worker identik pada seluruh isi logika', () => {
    const backendPath = path.resolve(__dirname, '../services/cover-letter-pdf.ts')  // Panggil path.resolve
    const workerPath = path.resolve(__dirname, '../../worker/src/lib/coverLetterPdf.ts')  // Panggil path.resolve
    assert.ok(existsSync(backendPath), 'backend cover-letter-pdf.ts harus ada')  // Cek: existsSync(backendPath) bernilai benar (backend cover-letter-pdf.ts harus ada)
    if (existsSync(workerPath)) {
      const stripHeader = (s: string) => s.replace(/^(?:\/\/[^\n]*\n)+/, '').trim()  // Pembantu tes: fungsi stripHeader
      assert.equal(stripHeader(readFileSync(backendPath, 'utf8')), stripHeader(readFileSync(workerPath, 'utf8')))
    }
  })
})
