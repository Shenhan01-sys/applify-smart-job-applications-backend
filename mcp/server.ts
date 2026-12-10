// Memuat file .env ke `process.env` (dibutuhkan bila server MCP dijalankan sendiri lewat `npm run mcp:jobs`). Efek samping saat di-import.
/*
 * SERVER MCP "APPLIFY JOBS" (mcp/server.ts)
 *
 * PERAN FILE
 * Membungkus semua klien sumber lowongan Applify (Greenhouse, Lever, Dealls, Glints, JobStreet, dst.) sebagai server MCP (Model Context
 * Protocol) sungguhan. MCP adalah protokol standar agar program lain, termasuk agen AI, dapat memanggil "tool" lewat JSON-RPC. File ini
 * mendaftarkan empat tool (`list_platforms`, `search_jobs`, `search_all_platforms`, `get_job_details`) dan bisa dijalankan dalam dua
 * mode: stdio (untuk agen AI desktop) atau HTTP (Streamable HTTP, untuk worker Applify). Server ini stateless dan TIDAK menyentuh database.
 *
 * POSISI DI ALUR APPLIFY
 * - Dua jalur pencarian lowongan ada dan berbeda:
 *   1. Tombol "Cari lowongan baru" di /jobs memanggil POST /api/automation/search -> services/automation.service.ts -> services/job-aggregation.service.ts ->
 *      `mcpRegistry` (services/mcp-registry.ts), LANGSUNG sebagai pemanggilan fungsi di proses backend. Jalur ini TIDAK lewat server MCP.
 *   2. Worker (tugas antrean `search`) memanggil server MCP ini lewat HTTP (`worker/src/lib/applifyJobsMcp.ts`, alamat dari env APPLIFY_JOBS_MCP_URL),
 *      tool `search_all_platforms`, lalu menyimpan hasilnya sendiri.
 * - File ini memanggil: `mcpRegistry` (daftar klien sumber), `aggregateJobs` (agregasi + ranking relevansi), SDK `@modelcontextprotocol/sdk`.
 * - Dijalankan: `npm run mcp:jobs` (stdio) atau `npm run mcp:jobs:http` (HTTP, port APPLIFY_JOBS_MCP_PORT, bawaan 8090).
 *
 * ANALOGI LARAVEL
 * Mirip daftar route RPC kecil yang berdiri sendiri (seperti `php artisan serve` terpisah dengan beberapa endpoint), bukan bagian dari
 * API utama. `registerTool` seperti mendaftarkan satu route beserta aturan validasi (zod = `$request->validate()` ditulis dalam kode).
 * Bagian keamanan HTTP (Host, Origin, token, batas ukuran badan, rate limit) setara middleware `throttle`, `TrustHosts`, dan pemeriksaan token.
 *
 * SIKLUS REQUEST HTTP (bukan Fastify; memakai modul `node:http` mentah)
 * request masuk -> `createServer` callback -> cek path (/health, /mcp) -> cek header Origin -> cek header Host -> hanya method POST -> cek token bearer
 * (bila dikonfigurasi) -> rate limit per pemanggil -> baca badan (dengan batas ukuran dan waktu) -> buat server MCP baru + transport -> `transport.handleRequest`
 * -> jawaban JSON-RPC. Setiap permintaan membuat instance server dan transport BARU (stateless) dan menutupnya saat respons selesai.
 *
 * DAFTAR ISI
 * - Konstanta batas: `DEFAULT_MCP_HOST`, `MAX_MCP_BODY_BYTES`, `DEFAULT_BODY_READ_TIMEOUT_MS`, `MAX_MCP_PLATFORMS`, `MAX_MCP_LIMIT_PER_SOURCE`, `MAX_MCP_SINGLE_LIMIT`, `DEFAULT_MCP_RATE_LIMIT`, `DEFAULT_MCP_LOOPBACK_RATE_LIMIT`.
 * - Penolong jaringan: `isLoopbackHost`, `isLoopbackAddress`, `resolveMcpRateLimits`, `parseHostname`, `isAllowedHostHeader`, `isAllowedOriginHeader`, `tokensEqual`, `extractRequestToken`, `parseCsvSet`.
 * - `HttpBodyError` : galat badan permintaan (400/408/413). `createMcpRateLimiter` : pembatas laju jendela geser di memori.
 * - `buildServer` : membuat server MCP dengan empat tool. `readBody` : membaca badan JSON dengan batas ukuran dan waktu.
 * - `McpHttpOptions`, `createMcpHttpServer` : server HTTP dengan semua pengamanan. `startHttp`, `main` : titik masuk. `invokedDirectly` : penjaga agar main() tidak jalan saat file di-import oleh tes.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Apa itu MCP dan kenapa dipakai?" Protokol standar agar model/agen memanggil alat eksternal dengan antarmuka seragam. Di Applify ia membungkus klien portal
 *   sehingga worker (dan agen AI desktop) dapat mencari lowongan tanpa mengimpor kode backend. Jalur backend sendiri memanggil registry langsung.
 * - "Bagaimana server ini diamankan?" Bawaan hanya mengikat ke 127.0.0.1; mengikat ke alamat lain WAJIB memakai token (`createMcpHttpServer` melempar galat bila tidak);
 *   header Host dan Origin diperiksa (anti DNS rebinding dan cross-origin); badan dibatasi 256 KB dan 10 detik; rate limit per pemanggil; tool membatasi jumlah platform dan hasil per sumber.
 * - "Kenapa token dibandingkan dengan hash dan `timingSafeEqual`?" Agar waktu perbandingan tidak membocorkan seberapa mirip tebakan token (timing attack) dan agar panjang buffer selalu sama.
 * - "Kenapa server dibuat ulang untuk setiap request?" Mode stateless: tidak ada sesi yang perlu disimpan; instance dan transport ditutup saat koneksi `close`.
 */
import 'dotenv/config'
// Modul `crypto` bawaan Node.js: dipakai untuk hash SHA-256 token (`createHash`) dan perbandingan waktu konstan (`timingSafeEqual`).
import crypto from 'node:crypto'
// Modul HTTP bawaan Node.js: `createServer` membuat server HTTP mentah (tanpa Fastify). `IncomingMessage`, `ServerResponse`, `Server` terutama dipakai sebagai tipe.
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
// SDK resmi MCP. `McpServer` = server tingkat tinggi tempat tool didaftarkan dengan `registerTool`.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
// Transport stdio: server berbicara lewat input/output standar proses (cara agen AI desktop menjalankan server MCP sebagai proses anak).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
// Transport HTTP MCP. Dipakai tanpa sesi (`sessionIdGenerator: undefined` di bawah), yaitu mode stateless.
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
// zod = pustaka validasi skema (mirip `$request->validate()` di Laravel, tetapi ditulis sebagai objek di kode). Dipakai untuk menjelaskan dan memvalidasi argumen tiap tool.
import { z } from 'zod'
// Objek tunggal berisi semua klien sumber lowongan (kunci = nama platform). `mcpRegistry.get('dealls')` memberi klien Dealls; `describe()` memberi daftar untuk tool `list_platforms`.
import { mcpRegistry } from '../services/mcp-registry.js'
// Fungsi agregasi lintas sumber (pencarian paralel, filter lokasi, hapus duplikat, skor relevansi); sama dengan yang dipakai jalur backend.
import { aggregateJobs } from '../services/job-aggregation.service.js'

/**
 * Applify Jobs MCP Server — server Model Context Protocol SUNGGUHAN yang
 * membungkus seluruh klien sumber lowongan Applify (Greenhouse, Lever, Ashby,
 * Workable, SmartRecruiters, JobStreet, Glints, Kalibrr, LinkedIn) sebagai tool MCP.
 *
 * Tool:
 *   - list_platforms        : daftar sumber + jenis + papan default
 *   - search_jobs           : cari di SATU sumber (butuh `company` untuk sumber ATS)
 *   - search_all_platforms  : agregasi lintas sumber + ranking relevansi deterministik
 *   - get_job_details       : detail satu lowongan (bila sumber mendukung)
 *
 * Transport:
 *   stdio (default)  -> untuk agen AI desktop (Claude Code, Kilo, dll.)
 *        npm run mcp:jobs
 *   Streamable HTTP  -> untuk worker Applify (APPLIFY_JOBS_MCP_URL=http://127.0.0.1:8090/mcp)
 *        npm run mcp:jobs:http      (port: APPLIFY_JOBS_MCP_PORT, default 8090; host default 127.0.0.1)
 *
 * Pengamanan HTTP (BS-P1-01, BS-P1-03):
 *   - Secara default mengikat hanya ke 127.0.0.1 (APPLIFY_JOBS_MCP_HOST).
 *   - Mengikat di luar loopback wajib menyertakan APPLIFY_JOBS_MCP_TOKEN (Bearer / x-mcp-token).
 *   - Pemeriksaan header Host & Origin (tolak browser cross-origin / DNS rebinding).
 *   - Batas ukuran body 256 KB (413), batas waktu baca (408), dan rate limit per pemanggil (429).
 *     Default 300/menit untuk pemanggil loopback (worker) dan 30/menit untuk lainnya;
 *     APPLIFY_JOBS_MCP_RATE_PER_MIN menimpa keduanya.
 *   - Batas fan-out tool: maksimal 10 platform dan limitPerSource maksimal 25.
 *
 * Server ini stateless dan TIDAK menyentuh database; penyimpanan dilakukan pemanggil
 * (backend /api/automation/search atau worker handler `search`).
 */

// Konstanta batas dan bawaan. `256 * 1024` = 256 KB; `10_000` dan `60_000` memakai pemisah angka (sama dengan 10000 dan 60000, milidetik).
// `as const` membuat objek hanya-baca dengan tipe literal (`maxRequests: 30`, bukan sekadar number). Bawaan 30 request per menit untuk pemanggil jarak jauh; 300 untuk pemanggil di mesin yang sama (worker), karena satu pencarian = sekitar 3 POST.
export const DEFAULT_MCP_HOST = '127.0.0.1'
export const MAX_MCP_BODY_BYTES = 256 * 1024
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000
export const MAX_MCP_PLATFORMS = 10
export const MAX_MCP_LIMIT_PER_SOURCE = 25
export const MAX_MCP_SINGLE_LIMIT = 50
export const DEFAULT_MCP_RATE_LIMIT = { maxRequests: 30, windowMs: 60_000 } as const
/** Pemanggil loopback (worker Applify di mesin yang sama) memakai batas lebih longgar: satu pencarian = ~3 POST. */
export const DEFAULT_MCP_LOOPBACK_RATE_LIMIT = { maxRequests: 300, windowMs: 60_000 } as const

// Nama host yang berarti "mesin ini sendiri" (loopback). `Set` = kumpulan nilai unik dengan pencarian cepat.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * Apakah `host` adalah alamat loopback (tidak dapat diakses dari jaringan luar). Membandingkan versi huruf kecil tanpa spasi dengan `LOOPBACK_HOSTS`.
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

// (Penjelasan tambahan.) Dipakai pada alamat SOCKET pemanggil. Langkah: kosong -> false; hapus awalan `::ffff:` (bentuk IPv4 yang dibungkus IPv6); lalu true bila `::1` atau cocok regex `^127(\.\d{1,3}){3}$`
// (angka 127 diikuti tiga kelompok titik + 1-3 digit, jadi 127.x.x.x). Tidak memeriksa rentang 0-255 tiap kelompok.
/** Alamat socket pemanggil ada di loopback (IPv4 127.x.x.x, IPv6 ::1, atau IPv4-mapped). */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false
  const a = addr.trim().toLowerCase().replace(/^::ffff:/, '')
  return a === '::1' || /^127(?:\.\d{1,3}){3}$/.test(a)
}

// (Penjelasan tambahan.) Nilai env diterima hanya bila berupa bilangan bulat positif (regex `^\d+$` lalu `Number.isSafeInteger` dan > 0); selain itu diabaikan dan bawaan dipakai.
// Nilai kembali: pasangan batas `{ loopback, remote }`; bila env sah, keduanya sama. Spread `{ ...DEFAULT }` menyalin objek agar konstanta asli tidak ikut berubah.
/**
 * Batas request per menit per pemanggil. APPLIFY_JOBS_MCP_RATE_PER_MIN (bilangan bulat positif) mengatur
 * batas untuk semua pemanggil; tanpa env, pemanggil loopback 300/menit dan pemanggil lain 30/menit.
 * Nilai env yang tidak valid diabaikan.
 */
export function resolveMcpRateLimits(
  envValue: string | undefined = process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN,
): { loopback: { maxRequests: number; windowMs: number }; remote: { maxRequests: number; windowMs: number } } {
  const raw = envValue?.trim()
  const parsed = raw && /^\d+$/.test(raw) ? Number(raw) : NaN
  if (Number.isSafeInteger(parsed) && parsed > 0) {
    const limit = { maxRequests: parsed, windowMs: DEFAULT_MCP_RATE_LIMIT.windowMs }
    return { loopback: limit, remote: limit }
  }
  return {
    loopback: { ...DEFAULT_MCP_LOOPBACK_RATE_LIMIT },
    remote: { ...DEFAULT_MCP_RATE_LIMIT },
  }
}

/**
 * Mengambil nama host dari header Host (membuang nomor port). Regex: `^(\[[0-9a-f:]+\]|[^:\s/@]+)(?::\d{1,5})?$` = (a) host IPv6 dalam kurung siku, ATAU (b) satu atau lebih karakter selain `:`, spasi, `/`, `@`;
 * lalu opsional `:port` 1-5 digit. Tidak cocok -> string kosong (dianggap tidak sah).
 */
function parseHostname(rawHostHeader: string | undefined): string {
  if (!rawHostHeader) return ''
  const trimmed = rawHostHeader.trim().toLowerCase()
  if (!trimmed) return ''
  const match = trimmed.match(/^(\[[0-9a-f:]+\]|[^:\s/@]+)(?::\d{1,5})?$/)
  return match ? match[1] : ''
}

/**
 * Pemeriksaan header Host untuk mencegah DNS rebinding (situs jahat yang mengarahkan nama domainnya ke 127.0.0.1 agar browser korban memanggil server lokal).
 * Host kosong atau tidak terbaca -> ditolak; loopback -> diizinkan; ada di daftar `allowedHosts` -> diizinkan; selain itu ditolak.
 */
export function isAllowedHostHeader(
  rawHostHeader: string | undefined,
  allowedHosts?: ReadonlySet<string>,
): boolean {
  const host = parseHostname(rawHostHeader)
  if (!host) return false
  if (isLoopbackHost(host)) return true
  if (allowedHosts && allowedHosts.has(host)) return true
  return false
}

/**
 * Pemeriksaan header Origin (dikirim browser pada permintaan lintas asal). Tanpa Origin (panggilan server ke server seperti worker) -> diizinkan. Dengan Origin -> hanya bila ada di daftar izin; bawaan daftar kosong, jadi semua browser lintas asal ditolak.
 */
export function isAllowedOriginHeader(
  originHeader: string | undefined,
  allowedOrigins?: ReadonlySet<string>,
): boolean {
  if (!originHeader) return true
  const normalized = originHeader.trim().toLowerCase()
  if (!normalized) return true
  return Boolean(allowedOrigins && allowedOrigins.has(normalized))
}

/**
 * Membandingkan token dalam waktu konstan: kedua string di-hash SHA-256 (panjang selalu 32 byte) lalu dibandingkan dengan `timingSafeEqual`. Mencegah timing attack.
 */
export function tokensEqual(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest()
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest()
  return crypto.timingSafeEqual(a, b)
}

/**
 * Mengambil token dari permintaan: header `Authorization: Bearer <token>` (regex `^Bearer\s+(.+)$`, huruf besar-kecil diabaikan) atau header `x-mcp-token`. Tidak ada -> null.
 */
function extractRequestToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i)
    if (m && m[1].trim()) return m[1].trim()
  }
  const header = req.headers['x-mcp-token']
  if (typeof header === 'string' && header.trim()) return header.trim()
  return null
}

/**
 * Mengubah teks "a,b,c" menjadi Set huruf kecil tanpa elemen kosong (dari env APPLIFY_JOBS_MCP_ALLOWED_HOSTS dan _ORIGINS).
 */
function parseCsvSet(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  )
}

// Galat khusus untuk masalah badan permintaan; `statusCode` bertipe gabungan literal 400, 408, atau 413. `readonly statusCode` di parameter konstruktor = sintaks singkat TypeScript yang sekaligus mendeklarasikan properti.
class HttpBodyError extends Error {
  constructor(
    readonly statusCode: 400 | 408 | 413,
    message: string,
  ) {
    super(message)
    this.name = 'HttpBodyError'
  }
}

/**
 * Membuat pembatas laju (jendela geser, di memori satu proses). Mengembalikan fungsi `(key, now) => { allowed: true } | { allowed: false, retryAfterSec }`.
 * Langkah per panggilan: (1) bila Map kunci > 1000 entri, bersihkan kunci yang semua catatan waktunya sudah lewat jendela; (2) ambil catatan waktu `key` yang masih dalam jendela; (3) bila jumlahnya >= batas, tolak dan hitung berapa detik lagi
 * sampai catatan tertua keluar jendela (minimal 1); (4) selain itu catat waktu sekarang dan izinkan.
 * Kalau diubah: batas terlalu rendah membuat worker kena 429 saat pencarian padat; Map tanpa pembersihan bisa membengkak.
 */
export function createMcpRateLimiter(
  maxRequests: number = DEFAULT_MCP_RATE_LIMIT.maxRequests,
  windowMs: number = DEFAULT_MCP_RATE_LIMIT.windowMs,
) {
  const hits = new Map<string, number[]>()
  return (key: string, now: number = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } => {
    const cutoff = now - windowMs
    if (hits.size > 1000) {
      for (const [k, ts] of hits) {
        if (ts.every((t) => t <= cutoff)) hits.delete(k)
      }
    }
    const recent = (hits.get(key) ?? []).filter((t) => t > cutoff)
    if (recent.length >= maxRequests) {
      hits.set(key, recent)
      const oldest = recent[0] ?? now
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
      return { allowed: false, retryAfterSec }
    }
    recent.push(now)
    hits.set(key, recent)
    return { allowed: true }
  }
}

// Pembungkus jawaban tool sesuai format MCP: daftar `content` berisi satu blok teks yang isinya JSON (`null, 2` = dirapikan dengan indentasi 2 spasi). `'text' as const` menyempitkan tipe menjadi literal 'text'.
const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })

/**
 * Membuat satu instance server MCP lengkap dengan empat tool.
 * Tool: (1) `list_platforms` = daftar sumber; (2) `search_jobs` = cari di satu sumber (sumber ATS wajib `company`); (3) `search_all_platforms` = agregasi lintas sumber; (4) `get_job_details` = detail satu lowongan.
 * Skema argumen memakai zod, termasuk batas: `limit` 1..50, maksimal 10 platform, `limitPerSource` 1..25, maksimal 20 perusahaan per platform dan 30 skill (mencegah satu panggilan memicu ratusan permintaan keluar).
 * Bila platform tidak dikenal, jawaban `isError: true`. Efek samping: tool memanggil situs portal lewat klien (jaringan keluar); tidak menulis database.
 */
export function buildServer(): McpServer {
  const server = new McpServer({ name: 'applify-jobs', version: '1.0.0' })

  server.registerTool(
    'list_platforms',
    {
      title: 'Daftar sumber lowongan',
      description: 'Daftar sumber lowongan yang didukung Applify beserta jenisnya (ats/board/browser) dan papan perusahaan default.',
      inputSchema: {},
    },
    async () => json(mcpRegistry.describe()),
  )

  server.registerTool(
    'search_jobs',
    {
      title: 'Cari lowongan di satu sumber',
      description:
        'Cari lowongan di satu sumber. Sumber ATS (greenhouse, lever, ashby, workable, smartrecruiters, breezy, teamtailor, manatal) wajib diberi `company` (slug papan karier).',
      inputSchema: {
        platform: z.string().describe('id sumber, mis. kalibrr, jobstreet, glints, greenhouse'),
        keywords: z.string().optional(),
        location: z.string().optional(),
        company: z.string().optional().describe('slug papan karier untuk sumber ATS'),
        limit: z.number().int().min(1).max(MAX_MCP_SINGLE_LIMIT).optional(),
      },
    },
    async ({ platform, keywords, location, company, limit }) => {
      const client = mcpRegistry.get(platform.toLowerCase())
      if (!client) return { ...json({ success: false, error: `sumber tidak dikenal: ${platform}` }), isError: true }
      const res = await client.searchJobs({ keywords, location, company, limit })
      return { ...json(res), isError: !res.success }
    },
  )

  server.registerTool(
    'search_all_platforms',
    {
      title: 'Agregasi lowongan lintas sumber',
      description:
        'Agregasi lowongan dari banyak sumber sekaligus, filter lokasi (default Indonesia atau remote), hapus duplikat, dan urutkan dengan skor relevansi weighted keyword overlap (0-100).',
      inputSchema: {
        keywords: z.string().optional(),
        location: z.string().optional().describe("default 'Indonesia, Remote' (Indonesia atau remote yang tidak dibatasi ke negara lain); 'any' untuk tanpa filter"),
        platforms: z.array(z.string()).max(MAX_MCP_PLATFORMS).optional().describe('default semua sumber non-browser (maks 10)'),
        companies: z.record(z.string(), z.array(z.string()).max(20)).optional().describe('override papan ATS, mis. {"greenhouse":["acommerce"]}'),
        skills: z.array(z.string()).max(30).optional().describe('skill kandidat untuk pembobotan relevansi'),
        limitPerSource: z.number().int().min(1).max(MAX_MCP_LIMIT_PER_SOURCE).optional(),
      },
    },
    async (args) => json(await aggregateJobs(args)),
  )

  server.registerTool(
    'get_job_details',
    {
      title: 'Detail lowongan',
      description: 'Ambil detail satu lowongan dari sumber yang mendukung (greenhouse, lever, smartrecruiters memerlukan company).',
      inputSchema: {
        platform: z.string(),
        jobId: z.string(),
        company: z.string().optional(),
      },
    },
    async ({ platform, jobId, company }) => {
      const client = mcpRegistry.get(platform.toLowerCase())
      if (!client) return { ...json({ success: false, error: `sumber tidak dikenal: ${platform}` }), isError: true }
      const res = await client.getJobDetails(jobId, company)
      return { ...json(res), isError: !res.success }
    },
  )

  return server
}

/**
 * Membaca badan permintaan HTTP sebagai JSON, dengan dua pengaman: batas ukuran dan batas waktu.
 * Langkah: (1) bila header Content-Length sudah melebihi batas, tolak 413 dan buang sisa data (`req.resume()`); (2) kumpulkan potongan (`chunks`) sambil menghitung total byte; lewat batas -> 413; (3) pasang timer (`timeoutMs`, `unref` agar tidak menahan proses) yang menolak 408 dan memutus koneksi;
 * (4) saat selesai, gabungkan potongan, kosong -> `undefined`, selain itu `JSON.parse` (gagal -> 400). `finish` memastikan hanya sekali selesai dan melepas semua listener (pembersihan).
 * Nilai kembali: Promise berisi data JSON atau undefined.
 */
async function readBody(
  req: IncomingMessage,
  maxBytes: number = MAX_MCP_BODY_BYTES,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<any> {
  const declaredLength = Number(req.headers['content-length'])
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    req.resume()
    throw new HttpBodyError(413, `Request body exceeds ${maxBytes} bytes`)
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let done = false

    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      fn()
    }

    const timer = setTimeout(() => {
      finish(() => {
        req.destroy()
        reject(new HttpBodyError(408, 'Request body read timeout'))
      })
    }, timeoutMs)
    timer.unref?.()

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        finish(() => {
          req.resume()
          reject(new HttpBodyError(413, `Request body exceeds ${maxBytes} bytes`))
        })
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      finish(() => {
        const raw = Buffer.concat(chunks).toString('utf8')
        if (!raw) {
          resolve(undefined)
          return
        }
        try {
          resolve(JSON.parse(raw))
        } catch {
          reject(new HttpBodyError(400, 'Invalid JSON body'))
        }
      })
    }

    const onError = (err: Error) => {
      finish(() => reject(err))
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

// Opsi server HTTP; semuanya opsional, hanya dipakai tes atau konfigurasi khusus. Bila kosong, nilai dibaca dari env APPLIFY_JOBS_MCP_*.
export interface McpHttpOptions {
  host?: string
  token?: string
  maxBodyBytes?: number
  bodyReadTimeoutMs?: number
  allowedHosts?: ReadonlySet<string>
  allowedOrigins?: ReadonlySet<string>
  rateLimit?: { maxRequests: number; windowMs: number }
}

/**
 * Membuat server HTTP Node untuk endpoint /mcp dan /health, lengkap dengan pengamanan.
 * Langkah penyiapan: (1) tentukan host dan token; host non-loopback tanpa token -> lempar galat; (2) hitung batas ukuran, batas waktu, daftar host dan origin yang diizinkan (host tempat mengikat ikut diizinkan kecuali 0.0.0.0 atau ::); (3) buat dua pembatas laju (loopback dan remote).
 * Urutan pemeriksaan per request: URL sah (400) -> /health (200) -> path /mcp (404) -> Origin (403) -> Host (403) -> method POST (405) -> token (401) -> rate limit (429) -> baca badan, bangun server + transport, tangani (galat: HttpBodyError sesuai statusnya, lainnya 500).
 * Kode galat JSON-RPC yang dipakai: -32600 (request tidak sah), -32001 (ditolak), -32000 (metode tidak diizinkan), -32002 (terlalu banyak request), -32700 (gagal membaca), -32603 (galat internal).
 * Kunci pembatas laju (`callerKey`): hash token bila ada, kalau tidak alamat IP socket.
 * Kalau diubah: melonggarkan pemeriksaan Host/Origin membuka server ke serangan DNS rebinding; menghapus token wajib untuk non-loopback membuka server tanpa autentikasi ke jaringan.
 */
export function createMcpHttpServer(opts: McpHttpOptions = {}): Server {
  const host = (opts.host ?? process.env.APPLIFY_JOBS_MCP_HOST ?? DEFAULT_MCP_HOST).trim() || DEFAULT_MCP_HOST
  const token = (opts.token ?? process.env.APPLIFY_JOBS_MCP_TOKEN ?? '').trim()
  if (!isLoopbackHost(host) && !token) {
    throw new Error(
      `[applify-jobs-mcp] Binding ke host non-loopback (${host}) wajib menyertakan APPLIFY_JOBS_MCP_TOKEN.`,
    )
  }

  const maxBodyBytes = opts.maxBodyBytes ?? MAX_MCP_BODY_BYTES
  const bodyReadTimeoutMs = opts.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  const configuredHosts = opts.allowedHosts ?? parseCsvSet(process.env.APPLIFY_JOBS_MCP_ALLOWED_HOSTS)
  const allowedHosts = new Set(configuredHosts)
  const normalizedBoundHost = host.toLowerCase()
  if (normalizedBoundHost !== '0.0.0.0' && normalizedBoundHost !== '::' && normalizedBoundHost !== '[::]') {
    allowedHosts.add(normalizedBoundHost)
  }
  const allowedOrigins = opts.allowedOrigins ?? parseCsvSet(process.env.APPLIFY_JOBS_MCP_ALLOWED_ORIGINS)
  // opts.rateLimit (eksplisit, dipakai tes) berlaku untuk semua pemanggil; selain itu batas dipilih menurut env dan asal pemanggil.
  const rateLimits = opts.rateLimit ? { loopback: opts.rateLimit, remote: opts.rateLimit } : resolveMcpRateLimits()
  const checkLoopbackRate = createMcpRateLimiter(rateLimits.loopback.maxRequests, rateLimits.loopback.windowMs)
  const checkRemoteRate = createMcpRateLimiter(rateLimits.remote.maxRequests, rateLimits.remote.windowMs)

  // `createServer(callback)` : callback dipanggil untuk SETIAP permintaan HTTP; di dalamnya `res.writeHead(status, headers).end(body)` mengirim jawaban. Berbeda dengan Fastify, tidak ada router atau hook; semua pemeriksaan berurutan di fungsi ini.
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid request URL' }, id: null }),
      )
      return
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', server: 'applify-jobs-mcp' }))
      return
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end('not found')
      return
    }
    if (!isAllowedOriginHeader(req.headers.origin, allowedOrigins)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Forbidden Origin' }, id: null }),
      )
      return
    }
    if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Forbidden Host' }, id: null }),
      )
      return
    }
    if (req.method !== 'POST') {
      // Mode stateless: tidak ada stream SSE/sesi yang perlu dibuka lewat GET/DELETE.
      res.writeHead(405, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null }),
      )
      return
    }

    const providedToken = extractRequestToken(req)
    if (token) {
      if (!providedToken || !tokensEqual(providedToken, token)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null }),
        )
        return
      }
    }

    const callerKey = providedToken
      ? `tok:${crypto.createHash('sha256').update(providedToken).digest('hex').slice(0, 16)}`
      : `ip:${req.socket.remoteAddress ?? 'unknown'}`
    // Memilih pembatas sesuai asal alamat socket (loopback = worker lokal dengan batas lebih longgar), lalu langsung memanggilnya dengan `callerKey`. `'retryAfterSec' in rate` di bawah = type guard pembeda hasil ditolak vs diizinkan.
    const rate = (isLoopbackAddress(req.socket.remoteAddress) ? checkLoopbackRate : checkRemoteRate)(callerKey)
    if ('retryAfterSec' in rate) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': String(rate.retryAfterSec),
      }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32002, message: 'Too many requests' }, id: null }),
      )
      return
    }

    try {
      const body = await readBody(req, maxBodyBytes, bodyReadTimeoutMs)
      const server = buildServer()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      // Saat koneksi selesai atau terputus, tutup transport dan server MCP agar tidak bocor memori (setiap request punya pasangan baru).
      res.on('close', () => {
        transport.close()
        server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (err: any) {
      if (!res.headersSent) {
        if (err instanceof HttpBodyError) {
          res.writeHead(err.statusCode, { 'content-type': 'application/json' }).end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message }, id: null }),
          )
          return
        }
        res.writeHead(500, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: err?.message ?? 'internal error' }, id: null }),
        )
      }
    }
  })
}

/**
 * Membuat server HTTP lalu mendengarkan di `host:port`. Parameter: `port`, `host` (bawaan dari env atau 127.0.0.1). Nilai kembali: server yang sudah mendengarkan.
 * Bungkus `Promise` manual: menolak bila ada event `error` (mis. port sudah dipakai), selesai saat `listen` berhasil. Pesan siap dicatat ke stderr (stdout dipakai MCP stdio untuk data).
 */
export async function startHttp(port: number, host: string = process.env.APPLIFY_JOBS_MCP_HOST || DEFAULT_MCP_HOST) {
  const http = createMcpHttpServer({ host })
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, host, () => {
      console.error(`[applify-jobs-mcp] Streamable HTTP siap di http://${host}:${port}/mcp`)
      resolve()
    })
  })
  return http
}

/**
 * Titik masuk saat file dijalankan langsung. Dengan argumen `--http` menjalankan server HTTP (port dari APPLIFY_JOBS_MCP_PORT, bawaan 8090); tanpa itu menjalankan mode stdio. Log memakai `console.error` (stderr) karena stdout dipakai untuk protokol MCP.
 */
async function main() {
  if (process.argv.includes('--http')) {
    await startHttp(Number(process.env.APPLIFY_JOBS_MCP_PORT) || 8090)
  } else {
    const server = buildServer()
    await server.connect(new StdioServerTransport())
    console.error('[applify-jobs-mcp] berjalan via stdio')
  }
}

// Penjaga "dijalankan langsung": regex `/mcp[\\/]server\.(ts|js)$/` mencocokkan path skrip yang dieksekusi (pemisah `\` atau `/` agar jalan di Windows dan macOS). Tanpa ini, meng-import file ini dari tes akan langsung menyalakan server.
// Jalankan hanya bila file ini dieksekusi langsung (bukan saat di-import oleh test).
const invokedDirectly = process.argv[1] && /mcp[\\/]server\.(ts|js)$/.test(process.argv[1])
if (invokedDirectly) {
  main().catch((err) => {
    console.error('[applify-jobs-mcp] gagal start:', err)
    process.exit(1)
  })
}
