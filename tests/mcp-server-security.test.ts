// Tes keamanan server MCP HTTP di mcp/server.ts: bind alamat, token, Origin/Host, ukuran body, rate limit, dan batas skema tool.
// Jenis: integrasi ringan. Server HTTP sungguhan dibuka di port acak pada alamat loopback, lalu diserang dengan permintaan mentah (node:http), tanpa jaringan luar.
// Jalankan: npx tsx --test tests/mcp-server-security.test.ts. Padanan Laravel: feature test HTTP ($this->postJson) untuk middleware auth, throttle, dan validasi ukuran.
// Konsep MCP: protokol agar AI memanggil "tool" lewat JSON-RPC; di sini server tool pencarian lowongan harus aman walau hanya dipakai lokal.
import test from 'node:test'
import assert from 'node:assert/strict'  // assert versi ketat (=== dan deepEqual)
import http from 'node:http'  // klien HTTP bawaan Node untuk mengirim permintaan mentah
import type { AddressInfo } from 'node:net'  // tipe alamat server untuk membaca port
import { Client } from '@modelcontextprotocol/sdk/client/index.js'  // klien MCP resmi dari SDK, dipakai di test skema tool
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'  // transport dalam memori: klien dan server berbicara tanpa jaringan
// Konstanta dan fungsi dari server MCP yang diuji:
import {
  DEFAULT_MCP_HOST,  // host bawaan (loopback)
  DEFAULT_MCP_LOOPBACK_RATE_LIMIT,  // batas laju bawaan untuk pemanggil loopback
  DEFAULT_MCP_RATE_LIMIT,  // batas laju bawaan untuk pemanggil lain
  MAX_MCP_BODY_BYTES,  // batas ukuran body (256 KB)
  MAX_MCP_LIMIT_PER_SOURCE,  // batas jumlah hasil per sumber (25)
  MAX_MCP_PLATFORMS,  // batas jumlah platform (10)
  buildServer,  // pembuat server tool MCP
  createMcpHttpServer,  // pembuat server HTTP yang membungkus MCP
  isAllowedHostHeader,  // cek header Host yang diizinkan
  isAllowedOriginHeader,  // cek header Origin yang diizinkan
  isLoopbackAddress,  // cek alamat peminta itu loopback
  isLoopbackHost,  // cek nama host itu loopback
  resolveMcpRateLimits,  // baca batas laju dari env
} from '../mcp/server.js'

/**
 * BS-P1-01 & BS-P1-03 (audit 26 Nov 2026):
 *   - Default bind 127.0.0.1; bind non-loopback tanpa APPLIFY_JOBS_MCP_TOKEN ditolak saat start.
 *   - Token auth wajib saat dikonfigurasi (401 jika kosong/salah).
 *   - Header Origin eksternal dan Host non-internal ditolak (403).
 *   - Body > 256 KB ditolak (413), JSON rusak ditolak (400), dan rate limit mengembalikan 429 + Retry-After.
 *   - Skema tool search_all_platforms membatasi platforms <= 10 dan limitPerSource <= 25.
 */

// Pembantu: kirim permintaan HTTP mentah (tanpa SDK) ke port tertentu dan kumpulkan status, header, dan body balasan.
function sendRawRequest(
  port: number,  // port server uji
  opts: {  // opsi: metode, path, header tambahan, body
    method?: string
    path?: string
    headers?: Record<string, string>
    body?: string
  } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {  // hasil: status HTTP, header, dan isi body
  return new Promise((resolve, reject) => {  // dibungkus Promise karena http.request berbasis callback
    const req = http.request(  // buka koneksi ke server uji
      {
        host: '127.0.0.1',  // alamat loopback
        port,
        method: opts.method ?? 'POST',  // default POST
        path: opts.path ?? '/mcp',  // default path /mcp
        headers: {  // header dasar
          'content-type': 'application/json',  // body berupa JSON
          accept: 'application/json, text/event-stream',  // klien menyatakan menerima JSON atau SSE
          ...(opts.headers ?? {}),  // header dari test menimpa header dasar
        },
      },
      (res) => {  // callback saat balasan datang
        const chunks: Buffer[] = []  // penampung potongan data
        res.on('data', (c) => chunks.push(c as Buffer))  // kumpulkan setiap potongan
        res.on('end', () => {  // saat balasan selesai
          resolve({  // selesaikan Promise
            status: res.statusCode ?? 0,  // kode status HTTP
            headers: res.headers,  // header balasan
            body: Buffer.concat(chunks).toString('utf8'),  // gabungkan potongan jadi teks
          })
        })
      },
    )
    req.on('error', reject)  // kegagalan koneksi menolak Promise
    if (opts.body !== undefined) req.write(opts.body)  // tulis body bila ada
    req.end()  // kirim permintaan
  })
}

// Pembantu: nyalakan server di port acak (0 = pilih otomatis) lalu kembalikan nomor portnya.
async function listenLocal(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {  // tunggu sampai server siap
    server.once('error', reject)  // error saat listen menolak Promise
    server.listen(0, '127.0.0.1', () => resolve())  // port 0 = sistem operasi memilih port bebas
  })
  return (server.address() as AddressInfo).port  // baca port yang dipakai
}

// Pembantu: tutup server dan tunggu selesai supaya test tidak menggantung.
async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))  // tutup lalu selesaikan Promise
}

// Perilaku: host bawaan adalah loopback; bind ke alamat non-loopback tanpa token ditolak saat start (agar server tidak terbuka tanpa kunci).
test('BS-P1-01: default host 127.0.0.1 dan menolak bind non-loopback tanpa APPLIFY_JOBS_MCP_TOKEN', () => {
  assert.equal(DEFAULT_MCP_HOST, '127.0.0.1')  // host bawaan adalah loopback
  assert.equal(isLoopbackHost('127.0.0.1'), true)  // alamat IPv4 loopback dikenali
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)  // IPv6 loopback dikenali
  assert.equal(isLoopbackHost('0.0.0.0'), false)  // 0.0.0.0 (semua antarmuka) bukan loopback

  assert.throws(  // membuat server di 0.0.0.0 tanpa token harus melempar error
    () => createMcpHttpServer({ host: '0.0.0.0', token: '' }),  // token kosong
    /APPLIFY_JOBS_MCP_TOKEN/,  // pesan error menyebut variabel token
  )

  const ok = createMcpHttpServer({ host: '0.0.0.0', token: 'rahasia-internal-kuat' })  // dengan token kuat, bind non-loopback diizinkan
  ok.close()  // tutup lagi supaya tidak bocor

  assert.equal(isAllowedHostHeader('127.0.0.1:8090'), true)  // Host loopback dengan port diterima
  assert.equal(isAllowedHostHeader('localhost:8090'), true)
  assert.equal(isAllowedHostHeader('evil.example:8090'), false)  // Host asing ditolak (cegah DNS rebinding)
  assert.equal(isAllowedHostHeader('mcp.internal:8090', new Set(['mcp.internal'])), true)  // Host internal diterima bila masuk daftar izin
  assert.equal(isAllowedOriginHeader(undefined), true)  // tanpa Origin (klien non-browser) diterima
  assert.equal(isAllowedOriginHeader('https://evil.example'), false)  // Origin situs luar ditolak
  assert.equal(isAllowedOriginHeader('https://internal.local', new Set(['https://internal.local'])), true)  // Origin internal diterima bila masuk daftar izin
})

// Perilaku: Origin luar (403), Host asing (403), token hilang atau salah (401), JSON rusak (400), dan body lebih dari 256 KB (413) semuanya ditolak.
test('BS-P1-01: menolak Origin eksternal (403), Host asing (403), token hilang/salah (401), body > 256 KB (413), JSON rusak (400)', async () => {
  const srv = createMcpHttpServer({  // server dengan token dan batas laju longgar
    host: '127.0.0.1',
    token: 'internal-secret-token',  // token rahasia untuk test
    rateLimit: { maxRequests: 50, windowMs: 60_000 },
  })
  const port = await listenLocal(srv)  // nyalakan server
  try {  // try/finally supaya server pasti ditutup
    const health = await sendRawRequest(port, { method: 'GET', path: '/health' })  // jalur /health tanpa auth harus 200
    assert.equal(health.status, 200)  // health check sukses

    const badOrigin = await sendRawRequest(port, {  // Origin situs luar
      headers: { origin: 'https://evil.example', authorization: 'Bearer internal-secret-token' },
      body: '{}',
    })
    assert.equal(badOrigin.status, 403)  // ditolak 403

    const badHost = await sendRawRequest(port, {  // Host header penyerang
      headers: { host: 'attacker.example:8090', authorization: 'Bearer internal-secret-token' },
      body: '{}',
    })
    assert.equal(badHost.status, 403)  // ditolak 403

    const malformedHost = await sendRawRequest(port, {  // Host dengan port tidak valid
      headers: { host: '127.0.0.1:notaport', authorization: 'Bearer internal-secret-token' },
      body: '{}',
    })
    assert.equal(malformedHost.status, 403)  // ditolak 403

    const noToken = await sendRawRequest(port, { body: '{}' })  // tanpa token
    assert.equal(noToken.status, 401)  // 401 Unauthorized

    const wrongToken = await sendRawRequest(port, {  // token salah
      headers: { authorization: 'Bearer wrong-token' },
      body: '{}',
    })
    assert.equal(wrongToken.status, 401)  // 401 Unauthorized

    const altHeaderBadJson = await sendRawRequest(port, {  // token lewat header alternatif x-mcp-token tetapi JSON rusak
      headers: { 'x-mcp-token': 'internal-secret-token' },
      body: '{invalid-json',
    })
    assert.equal(altHeaderBadJson.status, 400)  // 400 Bad Request

    const huge = await sendRawRequest(port, {  // body lebih besar dari batas 256 KB
      headers: { authorization: 'Bearer internal-secret-token' },
      body: JSON.stringify({ pad: 'x'.repeat(MAX_MCP_BODY_BYTES + 1024) }),  // isi padding melebihi batas
    })
    assert.equal(huge.status, 413)  // 413 Payload Too Large
  } finally {
    await closeServer(srv)  // tutup server walau test gagal
  }
})

// Perilaku: bila permintaan melebihi batas, server membalas 429 dengan header Retry-After.
test('BS-P1-03: rate limit mengembalikan 429 dengan header Retry-After saat batas terlampaui', async () => {
  const srv = createMcpHttpServer({  // server dengan batas 2 permintaan per menit
    host: '127.0.0.1',
    token: 'rate-test-token',
    rateLimit: { maxRequests: 2, windowMs: 60_000 },
  })
  const port = await listenLocal(srv)  // nyalakan server
  try {
    const initPayload = JSON.stringify({  // pesan JSON-RPC initialize yang sah
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },  // versi protokol dan info klien
    })
    const r1 = await sendRawRequest(port, {  // permintaan pertama
      headers: { authorization: 'Bearer rate-test-token' },
      body: initPayload,
    })
    const r2 = await sendRawRequest(port, {  // permintaan kedua
      headers: { authorization: 'Bearer rate-test-token' },
      body: initPayload,
    })
    const r3 = await sendRawRequest(port, {  // permintaan ketiga melampaui batas
      headers: { authorization: 'Bearer rate-test-token' },
      body: initPayload,
    })
    assert.notEqual(r1.status, 429)  // permintaan 1 lolos
    assert.notEqual(r2.status, 429)  // permintaan 2 lolos
    assert.equal(r3.status, 429)  // permintaan 3 kena 429
    assert.ok(Number(r3.headers['retry-after']) >= 1)  // Retry-After minimal 1 detik
  } finally {
    await closeServer(srv)  // tutup server
  }
})

// Perilaku: batas laju bawaan 300 per menit untuk pemanggil loopback dan 30 per menit untuk pemanggil lain.
test('MCP rate limit: default 300/menit untuk loopback dan 30/menit untuk pemanggil lain', () => {
  const d = resolveMcpRateLimits(undefined)  // tanpa env: pakai bawaan
  assert.equal(d.loopback.maxRequests, 300)  // loopback 300
  assert.equal(d.remote.maxRequests, 30)  // remote 30
  assert.deepEqual(d.loopback, { ...DEFAULT_MCP_LOOPBACK_RATE_LIMIT })  // nilai loopback = konstanta bawaan
  assert.deepEqual(d.remote, { ...DEFAULT_MCP_RATE_LIMIT })  // nilai remote = konstanta bawaan
  assert.ok(d.loopback.maxRequests > d.remote.maxRequests)  // loopback lebih longgar dari remote
})

// Perilaku: variabel env laju menimpa semua pemanggil; nilai tidak valid diabaikan dan kembali ke bawaan.
test('MCP rate limit: APPLIFY_JOBS_MCP_RATE_PER_MIN menimpa batas semua pemanggil, nilai tidak valid diabaikan', () => {
  const o = resolveMcpRateLimits(' 120 ')  // spasi dipangkas, hasilnya 120
  assert.equal(o.loopback.maxRequests, 120)  // loopback 120
  assert.equal(o.remote.maxRequests, 120)  // remote 120
  for (const bad of ['', '0', '-5', 'abc', '1.5', '10req', 'Infinity']) {  // nilai buruk: kosong, nol, negatif, huruf, desimal, campuran, Infinity
    const r = resolveMcpRateLimits(bad)  // parse nilai buruk
    assert.equal(r.loopback.maxRequests, 300, `env ${JSON.stringify(bad)}`)  // loopback kembali 300
    assert.equal(r.remote.maxRequests, 30, `env ${JSON.stringify(bad)}`)  // remote kembali 30
  }
})

// Perilaku: isLoopbackAddress mengenali IPv4, IPv6, dan IPv4-mapped loopback saja.
test('MCP rate limit: isLoopbackAddress mengenali IPv4, IPv6, dan IPv4-mapped loopback saja', () => {
  for (const ok of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(ok), true, ok)  // semua bentuk loopback bernilai true
  for (const bad of ['10.0.0.5', '192.168.1.2', '8.8.8.8', '::ffff:10.0.0.5', '1270.0.0.1', '', undefined, null]) {  // alamat lain dan nilai aneh bernilai false
    assert.equal(isLoopbackAddress(bad as string | undefined), false, String(bad))  // bukan loopback
  }
})

// Perilaku: pemanggil loopback tanpa env tidak kena 429 pada 40 permintaan beruntun (bawaan 300).
test('MCP rate limit: pemanggil loopback tanpa env tidak kena 429 pada 40 request beruntun (default 300)', async () => {
  const prev = process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN  // simpan env lama
  delete process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN  // hapus env supaya bawaan berlaku
  const srv = createMcpHttpServer({ host: '127.0.0.1' })  // server tanpa token
  const port = await listenLocal(srv)  // nyalakan server
  try {
    const initPayload = JSON.stringify({  // pesan initialize yang sah
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
    })
    for (let i = 0; i < 40; i++) {  // 40 permintaan beruntun
      const r = await sendRawRequest(port, { body: initPayload })  // kirim satu permintaan
      assert.notEqual(r.status, 429, `request ke-${i + 1}`)  // tidak boleh 429
    }
  } finally {  // pulihkan keadaan di finally
    await closeServer(srv)  // tutup server
    if (prev === undefined) delete process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN  // kembalikan env lama atau hapus
    else process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN = prev
  }
})

// Perilaku: env laju=2 dibaca saat server dibuat dan permintaan ketiga kena 429.
test('MCP rate limit: env APPLIFY_JOBS_MCP_RATE_PER_MIN=2 dibaca saat server dibuat dan menghasilkan 429 pada request ke-3', async () => {
  const prev = process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN  // simpan env lama
  process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN = '2'  // set env laju 2
  const srv = createMcpHttpServer({ host: '127.0.0.1' })  // server dibuat setelah env di-set
  const port = await listenLocal(srv)  // nyalakan server
  try {
    const initPayload = JSON.stringify({  // pesan initialize
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
    })
    const r1 = await sendRawRequest(port, { body: initPayload })  // permintaan 1
    const r2 = await sendRawRequest(port, { body: initPayload })  // permintaan 2
    const r3 = await sendRawRequest(port, { body: initPayload })  // permintaan 3
    assert.notEqual(r1.status, 429)  // 1 lolos
    assert.notEqual(r2.status, 429)  // 2 lolos
    assert.equal(r3.status, 429)  // 3 kena 429
    assert.ok(Number(r3.headers['retry-after']) >= 1)  // Retry-After ada
  } finally {
    await closeServer(srv)  // tutup server
    if (prev === undefined) delete process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN  // pulihkan env
    else process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN = prev
  }
})

// Perilaku: skema tool search_all_platforms menolak platforms lebih dari 10 dan limitPerSource lebih dari 25.
test('BS-P1-03: skema search_all_platforms menolak platforms > 10 dan limitPerSource > 25', async () => {
  const server = buildServer()  // bangun server MCP sungguhan (tanpa HTTP)
  const client = new Client({ name: 'test-client', version: '1.0.0' })  // klien MCP uji
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()  // pasangan transport dalam memori
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])  // sambungkan keduanya

  try {
    const tooManyPlatforms = await client.callTool({  // panggil tool dengan 11 platform
      name: 'search_all_platforms',  // nama tool
      arguments: {
        platforms: Array.from({ length: MAX_MCP_PLATFORMS + 1 }, (_, i) => `p${i}`),  // jumlah platform melebihi batas
      },
    })
    assert.equal(tooManyPlatforms.isError, true)  // harus berstatus error
    assert.match(JSON.stringify(tooManyPlatforms.content), /at most|too_big|validation|<=|10/i)  // pesan error menyebut batas

    const tooManyPerSource = await client.callTool({  // panggil tool dengan limitPerSource 26
      name: 'search_all_platforms',
      arguments: {
        limitPerSource: MAX_MCP_LIMIT_PER_SOURCE + 1,  // melebihi batas per sumber
      },
    })
    assert.equal(tooManyPerSource.isError, true)  // harus berstatus error
    assert.match(JSON.stringify(tooManyPerSource.content), /less than or equal|too_big|validation|<=|25/i)  // pesan error menyebut batas
  } finally {
    await client.close()  // tutup klien
    await server.close()  // tutup server
  }
})
