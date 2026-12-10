// Tes konfigurasi deploy: parseAllowedOrigins, isOriginAllowed, primaryFrontendUrl, deployConfigWarnings, chromiumLaunchOptions (services/deploy-config), CORS lewat Fastify, serta beberapa tes yang membaca Dockerfile, .dockerignore, .gitignore, docker-compose, ecosystem.config.cjs sebagai teks.
// Tes jenis "pembaca teks": file dibaca sebagai string lalu dicek dengan regex, jadi mengubah isi file konfigurasi itu bisa menggagalkan tes ini. Padanan Laravel: tes yang membaca .env.example atau config/cors.php.
// Jalankan: npx tsx --test tests/deploy-config.test.ts
import { test } from 'node:test'  // Impor test dari node:test
import assert from 'node:assert/strict'  // Impor assert dari node:assert/strict
import { readFileSync } from 'node:fs'  // Impor readFileSync dari node:fs
import Fastify from 'fastify'  // Impor Fastify dari fastify
import cors from '@fastify/cors'  // Impor cors dari @fastify/cors
import {  // Impor fungsi konfigurasi deploy
  DEFAULT_FRONTEND_ORIGIN,  // Impor DEFAULT_FRONTEND_ORIGIN
  deployConfigWarnings,  // Impor deployConfigWarnings
  isOriginAllowed,  // Impor isOriginAllowed
  normalizeOrigin,  // Impor normalizeOrigin
  parseAllowedOrigins,  // Impor parseAllowedOrigins
  primaryFrontendUrl,  // Impor primaryFrontendUrl
} from '../services/deploy-config.ts'  // Sumber impor: ../services/deploy-config.ts
import { chromiumExecutablePath, chromiumLaunchOptions } from '../mcp/shared/browser.ts'  // Impor chromiumExecutablePath, chromiumLaunchOptions dari ../mcp/shared/browser.ts

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')  // Pembantu: baca file proyek relatif terhadap folder backend
/** Buang komentar baris supaya pemeriksaan teks tidak terkecoh oleh penjelasan. */
const noComments = (s: string, marker = '#') =>
  s  // Pembantu: buang baris komentar sebelum dicek (komentar tidak boleh memengaruhi regex)
    .split('\n')
    .filter((l) => !l.trim().startsWith(marker))
    .join('\n')

// ---- CORS dari FRONTEND_URL --------------------------------------------------------------------------

// Tes: daftar origin dipisah koma; spasi dan garis miring di ujung dibuang, entri kosong dibuang
test('parseAllowedOrigins: daftar dipisah koma, spasi dan "/" di ujung dibuang, entri kosong dibuang', () => {
  assert.deepEqual(parseAllowedOrigins('https://app.vercel.app, http://localhost:5173/ ,,'), [  // Masukan kotor
    'https://app.vercel.app',
    'http://localhost:5173',
  ])
  assert.deepEqual(parseAllowedOrigins('https://a.example'), ['https://a.example'])  // Cek: parseAllowedOrigins('https://a.example') berisi sama persis dengan ['https://a.example']
})

// Tes: kosong atau tidak diset memakai bawaan lokal
test('parseAllowedOrigins: kosong atau tidak diset memakai bawaan lokal', () => {
  assert.deepEqual(parseAllowedOrigins(undefined), [DEFAULT_FRONTEND_ORIGIN])  // Cek: parseAllowedOrigins(undefined) berisi sama persis dengan [DEFAULT_FRONTEND_ORIGIN]
  assert.deepEqual(parseAllowedOrigins(''), [DEFAULT_FRONTEND_ORIGIN])  // Cek: parseAllowedOrigins('') berisi sama persis dengan [DEFAULT_FRONTEND_ORIGIN]
  assert.deepEqual(parseAllowedOrigins(' , '), [DEFAULT_FRONTEND_ORIGIN])  // Cek: parseAllowedOrigins(' , ') berisi sama persis dengan [DEFAULT_FRONTEND_ORIGIN]
})

// Tes: origin di daftar lolos, yang lain ditolak, tanpa header Origin lolos
test('isOriginAllowed: origin di daftar lolos, yang lain ditolak, tanpa Origin lolos', () => {
  const allowed = parseAllowedOrigins('https://app.vercel.app,http://localhost:5173')  // Daftar origin yang diizinkan
  assert.equal(isOriginAllowed('https://app.vercel.app', allowed), true)  // Cek: isOriginAllowed('https://app.vercel.app', allowed) sama dengan true
  assert.equal(isOriginAllowed('http://localhost:5173', allowed), true)
  assert.equal(isOriginAllowed('https://evil.example', allowed), false)  // Cek: isOriginAllowed('https://evil.example', allowed) sama dengan false
  assert.equal(isOriginAllowed('https://app.vercel.app.evil.example', allowed), false)  // Cek: isOriginAllowed('https://app.vercel.app.evil.example', allowed) sama dengan false
  assert.equal(isOriginAllowed('*', allowed), false)  // Cek: isOriginAllowed('*', allowed) sama dengan false
  assert.equal(isOriginAllowed(undefined, allowed), true)  // Cek: isOriginAllowed(undefined, allowed) sama dengan true
})

// Tes: origin pertama sebagai URL frontend utama, dinormalkan; kosong memakai cadangan
test('primaryFrontendUrl: origin pertama, dinormalkan; kosong memakai cadangan', () => {
  assert.equal(primaryFrontendUrl('https://a.example/, https://b.example', 'http://x'), 'https://a.example')
  assert.equal(primaryFrontendUrl(undefined, 'http://localhost:5173'), 'http://localhost:5173')
  assert.equal(primaryFrontendUrl(' , ', 'http://localhost:5173'), 'http://localhost:5173')
  assert.equal(normalizeOrigin('  https://a.example// '), 'https://a.example')  // Cek: normalizeOrigin(' https://a.example// ') sama dengan 'https://a.example'
})

// Tes: CORS lewat Fastify; preflight dari origin Vercel diterima, dari origin asing tidak diberi header izin
test('CORS lewat Fastify: preflight dari origin Vercel diterima, dari origin asing tidak diberi header izin', async () => {
  const allowed = parseAllowedOrigins('https://app.vercel.app, http://localhost:5173')  // Daftar origin yang diizinkan
  const app = Fastify()  // Aplikasi Fastify uji
  await app.register(cors, {  // Daftarkan plugin CORS dengan fungsi origin
    origin: (origin, cb) => cb(null, isOriginAllowed(origin, allowed)),
    credentials: true,
  })
  app.get('/health', async () => ({ status: 'ok' }))  // Endpoint kesehatan palsu
  try {  // Blok try agar app ditutup
    const ok = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      method: 'OPTIONS',  // Preflight OPTIONS dari origin sah
      url: '/health',
      headers: { origin: 'https://app.vercel.app', 'access-control-request-method': 'GET' },
    })
    assert.equal(ok.headers['access-control-allow-origin'], 'https://app.vercel.app')  // Cek: ok.headers['access-control-allow-origin'] sama dengan 'https://app.vercel.app'
    assert.equal(ok.headers['access-control-allow-credentials'], 'true')  // Cek: ok.headers['access-control-allow-credentials'] sama dengan 'true'

    const bad = await app.inject({  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
      method: 'OPTIONS',  // Preflight dari origin asing
      url: '/health',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    })
    assert.equal(bad.headers['access-control-allow-origin'], undefined)  // Cek: bad.headers['access-control-allow-origin'] sama dengan undefined

    const health = await app.inject({ method: 'GET', url: '/health' })  // Kirim permintaan HTTP palsu lewat app.inject (tanpa jaringan sungguhan)
    assert.equal(health.statusCode, 200)  // Cek: health.statusCode sama dengan 200
  } finally {  // Tutup app
    await app.close()  // Tutup aplikasi Fastify uji agar proses tes bisa selesai
  }
})

// ---- Peringatan konfigurasi produksi ------------------------------------------------------------------

// Tes: di luar production tidak ada peringatan
test('deployConfigWarnings: di luar production kosong', () => {
  assert.deepEqual(deployConfigWarnings({ NODE_ENV: 'development' }), [])  // Cek: deployConfigWarnings({ NODE_ENV: 'development' }) berisi sama persis dengan []
  assert.deepEqual(deployConfigWarnings({}), [])  // Cek: deployConfigWarnings({}) berisi sama persis dengan []
})

test('deployConfigWarnings: production tanpa FRONTEND_URL atau hanya localhost diperingatkan', () => {
  const none = deployConfigWarnings({ NODE_ENV: 'production' })  // Tanpa FRONTEND_URL
  assert.ok(none.some((w) => w.includes('FRONTEND_URL belum diisi')))  // Cek: none.some((w) => w.includes('FRONTEND_URL belum diisi')) bernilai benar
  const local = deployConfigWarnings({ NODE_ENV: 'production', FRONTEND_URL: 'http://localhost:3000,http://127.0.0.1:5173' })  // Panggil deployConfigWarnings
  assert.ok(local.some((w) => w.includes('hanya berisi alamat lokal')))  // Cek: local.some((w) => w.includes('hanya berisi alamat lokal')) bernilai benar
  const good = deployConfigWarnings({ NODE_ENV: 'production', FRONTEND_URL: 'https://app.vercel.app,http://localhost:5173' })  // Panggil deployConfigWarnings
  assert.deepEqual(good, [])  // Cek: good berisi sama persis dengan []
})

// Tes: Gmail aktif tanpa GOOGLE_REDIRECT_URI, secret, atau kunci enkripsi diperingatkan
test('deployConfigWarnings: Gmail aktif tanpa GOOGLE_REDIRECT_URI, secret, atau kunci enkripsi diperingatkan (F10)', () => {
  const w = deployConfigWarnings({  // Konfigurasi kurang lengkap
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.vercel.app',
    GOOGLE_CLIENT_ID: 'id',
  })
  assert.ok(w.some((x) => x.includes('GOOGLE_REDIRECT_URI')))  // Cek: w.some((x) => x.includes('GOOGLE_REDIRECT_URI')) bernilai benar
  assert.ok(w.some((x) => x.includes('GOOGLE_CLIENT_SECRET')))  // Cek: w.some((x) => x.includes('GOOGLE_CLIENT_SECRET')) bernilai benar
  assert.ok(w.some((x) => x.includes('OAUTH_TOKEN_ENCRYPTION_KEY')))  // Cek: w.some((x) => x.includes('OAUTH_TOKEN_ENCRYPTION_KEY')) bernilai benar
  const ok = deployConfigWarnings({  // Konfigurasi lengkap: tanpa peringatan
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://app.vercel.app',
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 's',
    GOOGLE_REDIRECT_URI: 'https://api.example/api/oauth/google/callback',
    SESSION_ENCRYPTION_KEY: 'k'.repeat(40),
  })
  assert.deepEqual(ok, [])  // Cek: ok berisi sama persis dengan []
})

// Tes: peringatan tidak pernah memuat nilai variabel (rahasia tidak bocor)
test('deployConfigWarnings: tidak pernah memuat nilai variabel', () => {
  const secret = 'rahasia-yang-tidak-boleh-bocor-123'  // Nilai rahasia palsu
  const all = deployConfigWarnings({  // Kumpulkan semua peringatan
    NODE_ENV: 'production',
    FRONTEND_URL: 'http://localhost:3000',
    GOOGLE_CLIENT_ID: secret,
    SESSION_ENCRYPTION_KEY: '',
  }).join('\n')
  assert.ok(all.length > 0)  // Cek: all.length > 0 bernilai benar
  assert.ok(!all.includes(secret))  // Cek: all.includes(secret) bernilai salah
})

// ---- Chromium untuk Playwright ------------------------------------------------------------------------

// Tes: executablePath hanya ditambahkan bila env diisi, opsi lain utuh
test('chromiumLaunchOptions: executablePath hanya ditambahkan bila env diisi, opsi lain utuh', () => {
  const base = { headless: true, args: ['--no-sandbox'] }  // Opsi dasar Chromium
  assert.deepEqual(chromiumLaunchOptions(base, {}), base)  // Cek: chromiumLaunchOptions(base, {}) berisi sama persis dengan base
  assert.deepEqual(chromiumLaunchOptions(base, { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '  ' }), base)
  assert.deepEqual(chromiumLaunchOptions(base, { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '/usr/bin/chromium' }), {
    ...base,
    executablePath: '/usr/bin/chromium',
  })
  assert.equal(chromiumExecutablePath({}), undefined)  // Cek: chromiumExecutablePath({}) sama dengan undefined
})

// Tes: klien LinkedIn dan Glints meluncurkan Chromium lewat chromiumLaunchOptions (tes pembaca teks)
test('klien LinkedIn dan Glints meluncurkan Chromium lewat chromiumLaunchOptions', () => {
  assert.match(read('mcp/linkedin/index.ts'), /chromium\.launch\(chromiumLaunchOptions\(/)
  assert.match(read('mcp/glints/index.ts'), /chromium\.launch\(chromiumLaunchOptions\(/)  // Cek: read('mcp/glints/index.ts') cocok dengan pola /chromium\.launch\(chromiumLaunchOptions\(/
})

// ---- Berkas deploy -----------------------------------------------------------------------------------

// Tes: Dockerfile; tahap build memasang devDependencies, tahap akhir hanya dependency produksi
test('Dockerfile: tahap build memasang devDependencies, tahap akhir hanya dependency produksi (F8a)', () => {
  const d = noComments(read('Dockerfile'))  // Baca Dockerfile tanpa komentar
  const [, afterBuild] = d.split(/FROM node:22-alpine AS build/)  // Bagian setelah tahap build
  const buildStage = afterBuild.split(/FROM node:22-alpine AS prod-deps/)[0]  // Isi tahap build
  assert.match(buildStage, /RUN npm ci\s*\n/)  // Cek: buildStage cocok dengan pola /RUN npm ci\s*\n/
  assert.doesNotMatch(buildStage, /--omit=dev|--only=production/)  // Cek: buildStage tidak cocok dengan pola /--omit=dev|--only=production/
  assert.match(buildStage, /RUN npm run build/)  // Cek: buildStage cocok dengan pola /RUN npm run build/
  assert.match(d, /RUN npm ci --omit=dev/)  // Cek: d cocok dengan pola /RUN npm ci --omit=dev/
  // tahap akhir menyalin node_modules dari prod-deps, bukan dari build
  assert.match(d, /COPY --from=prod-deps[^\n]*\/app\/node_modules/)
  assert.doesNotMatch(d, /COPY --from=build[^\n]*node_modules/)  // Cek: d tidak cocok dengan pola /COPY --from=build[^\n]*node_modules/
})

// Tes: config/job-boards.json ikut image, path Chromium benar, PORT dan CMD benar
test('Dockerfile: config/job-boards.json ikut image, path Chromium benar, PORT dan CMD benar (F8c, F8d)', () => {
  const d = noComments(read('Dockerfile'))  // Baca Dockerfile
  assert.match(d, /COPY [^\n]*\bconfig \.\/config/)  // Cek: d cocok dengan pola /COPY [^\n]*\bconfig \.\/config/
  assert.match(d, /PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=\/usr\/bin\/chromium\b/)  // Cek: d cocok dengan pola /PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=\/usr\/bin\/chromium\b/
  assert.doesNotMatch(d, /chromium-browser/)  // Cek: d tidak cocok dengan pola /chromium-browser/
  assert.match(d, /CMD \["node", "dist\/api\/index\.js"\]/)  // Cek: d cocok dengan pola /CMD \["node", "dist\/api\/index\.js"\]/
  assert.match(d, /process\.env\.PORT/)  // Cek: d cocok dengan pola /process\.env\.PORT/
})

// Tes: pdf-parse-worker.mjs ikut image karena tsc tidak menyalin file .mjs ke dist
test('Dockerfile: pdf-parse-worker.mjs ikut image karena tsc tidak menyalin .mjs ke dist (gel7 P2-6)', () => {
  const d = noComments(read('Dockerfile'))  // Baca Dockerfile
  // linkedin-pdf.ts mencari ../../services/pdf-parse-worker.mjs dari dist/services, yaitu /app/services di image.
  assert.match(d, /COPY [^\n]*services\/pdf-parse-worker\.mjs \.\/services\/pdf-parse-worker\.mjs/)
  assert.match(read('services/linkedin-pdf.ts'), /\.\.\/\.\.\/services\/pdf-parse-worker\.mjs/)
})

// Tes: .dockerignore membuang .env, node_modules, dist, dan .git
test('.dockerignore membuang .env, node_modules, dist, .git (F8b)', () => {
  const lines = read('.dockerignore')  // Baca baris .dockerignore
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  for (const need of ['.env', 'node_modules', 'dist', '.git']) {  // Setiap entri wajib ada
    assert.ok(lines.includes(need), `.dockerignore harus memuat ${need}`)  // Cek: lines.includes(need) bernilai benar
  }
  assert.ok(!lines.includes('config'), 'config/ tidak boleh dibuang: dibaca saat jalan')  // Cek: lines.includes('config') bernilai salah (config/ tidak boleh dibuang: dibaca saat jalan)
})

// Tes: package-lock.json ikut di git supaya npm ci di Dockerfile bisa jalan
test('package-lock.json ikut di git supaya `npm ci` di Dockerfile bisa jalan', () => {
  const lines = read('.gitignore')  // Baca baris .gitignore
    .split('\n')
    .map((l) => l.trim())
  assert.ok(!lines.includes('package-lock.json'))  // Cek: lines.includes('package-lock.json') bernilai salah
})

// Tes: api/index.ts listen di 0.0.0.0 dengan PORT dari env, ada /health, tanpa alamat lokal ter-hardcode
test('api/index.ts: listen di 0.0.0.0 dengan PORT dari env, /health ada, tanpa localhost ter-hardcode di Swagger (F9)', () => {
  const src = read('api/index.ts')  // Baca source
  const code = src  // Buang baris komentar
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n')
  assert.match(code, /Number\(process\.env\.PORT\)/)  // Cek: code cocok dengan pola /Number\(process\.env\.PORT\)/
  assert.match(code, /host:\s*'0\.0\.0\.0'/)  // Cek: code cocok dengan pola /host:\s*'0\.0\.0\.0'/
  assert.match(code, /app\.get\('\/health'/)  // Cek: code cocok dengan pola /app\.get\('\/health'/
  assert.match(code, /parseAllowedOrigins\(process\.env\.FRONTEND_URL\)/)  // Cek: code cocok dengan pola /parseAllowedOrigins\(process\.env\.FRONTEND_URL\)/
  assert.doesNotMatch(code, /url:\s*'http:\/\/localhost:4000'/)
})

// Config as Code (railway.toml) diganti IaC `.railway/railway.ts` pada 1 Desember 2026 (deprecated di Railway).
test('IaC Railway backend: builder Dockerfile dan healthcheck ke /health yang memang ada di api/index.ts', () => {
  const t = noComments(read('.railway/railway.ts'))  // Panggil noComments
  assert.match(t, /export const partial = "backend"/)  // Cek: t cocok dengan pola /export const partial = "backend"/
  assert.match(t, /builder: "DOCKERFILE"/)  // Cek: t cocok dengan pola /builder: "DOCKERFILE"/
  assert.match(t, /healthcheck: "\/health"/)  // Cek: t cocok dengan pola /healthcheck: "\/health"/
  assert.match(t, /variables: \{ managed: false \}/, 'variabel dan rahasia tidak dikelola dari file')  // Cek: t cocok dengan pola /variables: \{ managed: false \}/ (variabel dan rahasia tidak dikelola dari file)
  assert.match(read('api/index.ts'), /app\.get\('\/health'/)  // Cek: read('api/index.ts') cocok dengan pola /app\.get\('\/health'/
  assert.throws(() => read('railway.toml'), 'railway.toml lama tidak boleh kembali')
  assert.ok(read('.dockerignore').split('\n').map((l) => l.trim()).includes('.railway'))  // Cek: read('.dockerignore').split('\n').map((l) => l.trim()).includes('.railway') bernilai benar
})

// Tes: docker-compose backend tanpa layanan worker yang salah dan tanpa Redis terbuka
test('docker-compose backend: tanpa layanan worker yang salah dan tanpa Redis terbuka (F6, F7)', () => {
  const c = noComments(read('docker-compose.yml'))  // Baca docker-compose
  assert.doesNotMatch(c, /queue\.service\.js/)  // Cek: c tidak cocok dengan pola /queue\.service\.js/
  assert.doesNotMatch(c, /6379/)  // Cek: c tidak cocok dengan pola /6379/
  assert.doesNotMatch(c, /redis/i)  // Cek: c tidak cocok dengan pola /redis/i
})

// Tes: ecosystem.config.cjs tanpa worker queue.service.js, tanpa wait_ready, tanpa placeholder deploy
test('ecosystem.config.cjs: tanpa worker queue.service.js, tanpa wait_ready, tanpa placeholder deploy (F6, F20)', () => {
  const e = noComments(read('ecosystem.config.cjs'), '//')  // Baca konfigurasi PM2
  assert.doesNotMatch(e, /queue\.service\.js/)  // Cek: e tidak cocok dengan pola /queue\.service\.js/
  assert.doesNotMatch(e, /wait_ready/)  // Cek: e tidak cocok dengan pola /wait_ready/
  assert.doesNotMatch(e, /your-aws-ip/)  // Cek: e tidak cocok dengan pola /your-aws-ip/
  assert.doesNotMatch(e, /deploy:/)  // Cek: e tidak cocok dengan pola /deploy:/
})
