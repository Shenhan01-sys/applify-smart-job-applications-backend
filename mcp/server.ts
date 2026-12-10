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
export const MAX_MCP_BODY_BYTES = 256 * 1024  // batas ukuran badan permintaan: 256 KB
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000  // batas waktu membaca badan: 10 detik
export const MAX_MCP_PLATFORMS = 10  // maksimal sumber pada pencarian agregasi
export const MAX_MCP_LIMIT_PER_SOURCE = 25  // maksimal lowongan per sumber pada agregasi
export const MAX_MCP_SINGLE_LIMIT = 50  // maksimal lowongan pada pencarian satu sumber
export const DEFAULT_MCP_RATE_LIMIT = { maxRequests: 30, windowMs: 60_000 } as const  // batas bawaan pemanggil luar: 30 permintaan per menit
/** Pemanggil loopback (worker Applify di mesin yang sama) memakai batas lebih longgar: satu pencarian = ~3 POST. */
export const DEFAULT_MCP_LOOPBACK_RATE_LIMIT = { maxRequests: 300, windowMs: 60_000 } as const

// Nama host yang berarti "mesin ini sendiri" (loopback). `Set` = kumpulan nilai unik dengan pencarian cepat.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * Apakah `host` adalah alamat loopback (tidak dapat diakses dari jaringan luar). Membandingkan versi huruf kecil tanpa spasi dengan `LOOPBACK_HOSTS`.
 */
export function isLoopbackHost(host: string): boolean {
  // Cari host (huruf kecil, tanpa spasi) di kumpulan loopback; hasilnya true atau false.
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

// (Penjelasan tambahan.) Dipakai pada alamat SOCKET pemanggil. Langkah: kosong -> false; hapus awalan `::ffff:` (bentuk IPv4 yang dibungkus IPv6); lalu true bila `::1` atau cocok regex `^127(\.\d{1,3}){3}$`
// (angka 127 diikuti tiga kelompok titik + 1-3 digit, jadi 127.x.x.x). Tidak memeriksa rentang 0-255 tiap kelompok.
/** Alamat socket pemanggil ada di loopback (IPv4 127.x.x.x, IPv6 ::1, atau IPv4-mapped). */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  // Alamat kosong: bukan loopback.
  if (!addr) return false
  // Rapikan alamat; buang awalan `::ffff:` (IPv4 yang dibungkus IPv6).
  const a = addr.trim().toLowerCase().replace(/^::ffff:/, '')
  // Loopback bila `::1` atau berbentuk 127.x.x.x (regex: 127 diikuti tiga kelompok titik dan 1 sampai 3 digit).
  return a === '::1' || /^127(?:\.\d{1,3}){3}$/.test(a)
}  // akhir: export function isLoopbackAddress(addr: string | undefi...

// (Penjelasan tambahan.) Nilai env diterima hanya bila berupa bilangan bulat positif (regex `^\d+$` lalu `Number.isSafeInteger` dan > 0); selain itu diabaikan dan bawaan dipakai.
// Nilai kembali: pasangan batas `{ loopback, remote }`; bila env sah, keduanya sama. Spread `{ ...DEFAULT }` menyalin objek agar konstanta asli tidak ikut berubah.
/**
 * Batas request per menit per pemanggil. APPLIFY_JOBS_MCP_RATE_PER_MIN (bilangan bulat positif) mengatur
 * batas untuk semua pemanggil; tanpa env, pemanggil loopback 300/menit dan pemanggil lain 30/menit.
 * Nilai env yang tidak valid diabaikan.
 */
export function resolveMcpRateLimits(
  envValue: string | undefined = process.env.APPLIFY_JOBS_MCP_RATE_PER_MIN,  // nilai env batas per menit (bawaan dari process.env)
): { loopback: { maxRequests: number; windowMs: number }; remote: { maxRequests: number; windowMs: number } } {  // tipe hasil: batas untuk pemanggil loopback dan pemanggil luar
  // Rapikan nilai env; `?.` aman bila undefined.
  const raw = envValue?.trim()
  // Terima hanya bila seluruhnya angka (regex `^\d+$`); selain itu NaN.
  const parsed = raw && /^\d+$/.test(raw) ? Number(raw) : NaN
  // Angka sah dan lebih dari 0: pakai nilai env untuk semua pemanggil.
  if (Number.isSafeInteger(parsed) && parsed > 0) {
    const limit = { maxRequests: parsed, windowMs: DEFAULT_MCP_RATE_LIMIT.windowMs }  // batas dari env, jendela waktu bawaan
    return { loopback: limit, remote: limit }  // pemanggil loopback dan luar memakai batas yang sama
  }
  // Env kosong atau tidak sah: pakai batas bawaan masing-masing.
  return {
    loopback: { ...DEFAULT_MCP_LOOPBACK_RATE_LIMIT },  // salinan batas longgar untuk loopback
    remote: { ...DEFAULT_MCP_RATE_LIMIT },  // salinan batas bawaan untuk pemanggil luar
  }
}  // akhir: : { loopback: { maxRequests: number; windowMs: number }...

/**
 * Mengambil nama host dari header Host (membuang nomor port). Regex: `^(\[[0-9a-f:]+\]|[^:\s/@]+)(?::\d{1,5})?$` = (a) host IPv6 dalam kurung siku, ATAU (b) satu atau lebih karakter selain `:`, spasi, `/`, `@`;
 * lalu opsional `:port` 1-5 digit. Tidak cocok -> string kosong (dianggap tidak sah).
 */
function parseHostname(rawHostHeader: string | undefined): string {
  // Header Host kosong: kembalikan teks kosong.
  if (!rawHostHeader) return ''
  // Rapikan: buang spasi, huruf kecil.
  const trimmed = rawHostHeader.trim().toLowerCase()
  // Kosong setelah dirapikan: kembalikan teks kosong.
  if (!trimmed) return ''
  // Cocokkan pola host (IPv6 dalam kurung atau satu kata) dengan port opsional di belakangnya.
  const match = trimmed.match(/^(\[[0-9a-f:]+\]|[^:\s/@]+)(?::\d{1,5})?$/)
  // Kembalikan bagian host saja; tidak cocok berarti teks kosong.
  return match ? match[1] : ''
}  // akhir: function parseHostname(rawHostHeader: string | undefine...

/**
 * Pemeriksaan header Host untuk mencegah DNS rebinding (situs jahat yang mengarahkan nama domainnya ke 127.0.0.1 agar browser korban memanggil server lokal).
 * Host kosong atau tidak terbaca -> ditolak; loopback -> diizinkan; ada di daftar `allowedHosts` -> diizinkan; selain itu ditolak.
 */
export function isAllowedHostHeader(
  rawHostHeader: string | undefined,  // nilai header Host mentah
  allowedHosts?: ReadonlySet<string>,  // daftar host tambahan yang diizinkan
): boolean {  // true bila host diizinkan
  // Ambil nama host tanpa port.
  const host = parseHostname(rawHostHeader)
  // Host tidak terbaca: tolak.
  if (!host) return false
  // Host loopback (localhost dan sejenisnya): izinkan.
  if (isLoopbackHost(host)) return true
  // Host ada di daftar izin (env atau host tempat server diikat): izinkan.
  if (allowedHosts && allowedHosts.has(host)) return true
  // Selain itu: tolak.
  return false
}

/**
 * Pemeriksaan header Origin (dikirim browser pada permintaan lintas asal). Tanpa Origin (panggilan server ke server seperti worker) -> diizinkan. Dengan Origin -> hanya bila ada di daftar izin; bawaan daftar kosong, jadi semua browser lintas asal ditolak.
 */
export function isAllowedOriginHeader(
  originHeader: string | undefined,  // nilai header Origin
  allowedOrigins?: ReadonlySet<string>,  // daftar origin yang diizinkan
): boolean {  // true bila diizinkan
  // Tanpa Origin (bukan browser, mis. worker): izinkan.
  if (!originHeader) return true
  // Rapikan Origin.
  const normalized = originHeader.trim().toLowerCase()
  // Origin kosong setelah dirapikan: izinkan.
  if (!normalized) return true
  // Origin berisi: izinkan hanya bila ada di daftar izin.
  return Boolean(allowedOrigins && allowedOrigins.has(normalized))
}

/**
 * Membandingkan token dalam waktu konstan: kedua string di-hash SHA-256 (panjang selalu 32 byte) lalu dibandingkan dengan `timingSafeEqual`. Mencegah timing attack.
 */
export function tokensEqual(provided: string, expected: string): boolean {
  // Hash SHA-256 token yang dikirim: panjangnya selalu 32 byte.
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest()
  // Hash SHA-256 token yang diharapkan.
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest()
  // Bandingkan dalam waktu konstan (timingSafeEqual) supaya isi token tidak bocor lewat lama perbandingan.
  return crypto.timingSafeEqual(a, b)
}  // akhir: export function tokensEqual(provided: string, expected:...

/**
 * Mengambil token dari permintaan: header `Authorization: Bearer <token>` (regex `^Bearer\s+(.+)$`, huruf besar-kecil diabaikan) atau header `x-mcp-token`. Tidak ada -> null.
 */
function extractRequestToken(req: IncomingMessage): string | null {
  // Ambil header Authorization.
  const auth = req.headers.authorization
  // Bila berupa teks:
  if (typeof auth === 'string') {
    // Cocokkan `Bearer <token>` (huruf besar-kecil diabaikan; `(.+)` menangkap token).
    const m = auth.match(/^Bearer\s+(.+)$/i)
    // Token ada dan tidak kosong: kembalikan token itu.
    if (m && m[1].trim()) return m[1].trim()
  }  // akhir: if (typeof auth === 'string')
  // Cara alternatif: header x-mcp-token.
  const header = req.headers['x-mcp-token']
  // Bila berupa teks tidak kosong: kembalikan.
  if (typeof header === 'string' && header.trim()) return header.trim()
  // Tidak ada token di permintaan.
  return null
}  // akhir: function extractRequestToken(req: IncomingMessage): str...

/**
 * Mengubah teks "a,b,c" menjadi Set huruf kecil tanpa elemen kosong (dari env APPLIFY_JOBS_MCP_ALLOWED_HOSTS dan _ORIGINS).
 */
function parseCsvSet(raw: string | undefined): Set<string> {
  // Teks kosong: kembalikan Set kosong.
  if (!raw) return new Set()
  // Pecah di koma, rapikan huruf kecil, buang elemen kosong, jadikan Set.
  return new Set(
    raw  // teks mentah
      .split(',')  // pecah di koma
      .map((s) => s.trim().toLowerCase())  // rapikan tiap elemen
      .filter(Boolean),  // buang elemen kosong
  )  // akhir: return new Set
}  // akhir: function parseCsvSet(raw: string | undefined): Set<string>

// Galat khusus untuk masalah badan permintaan; `statusCode` bertipe gabungan literal 400, 408, atau 413. `readonly statusCode` di parameter konstruktor = sintaks singkat TypeScript yang sekaligus mendeklarasikan properti.
class HttpBodyError extends Error {
  // Konstruktor: menyimpan status HTTP lalu meneruskan pesan ke class Error.
  constructor(
    readonly statusCode: 400 | 408 | 413,  // status HTTP (disimpan sebagai properti lewat `readonly`)
    message: string,  // pesan galat
  ) {
    super(message)  // panggil konstruktor Error induk
    this.name = 'HttpBodyError'  // nama galat untuk log
  }
}  // akhir: class HttpBodyError extends Error

/**
 * Membuat pembatas laju (jendela geser, di memori satu proses). Mengembalikan fungsi `(key, now) => { allowed: true } | { allowed: false, retryAfterSec }`.
 * Langkah per panggilan: (1) bila Map kunci > 1000 entri, bersihkan kunci yang semua catatan waktunya sudah lewat jendela; (2) ambil catatan waktu `key` yang masih dalam jendela; (3) bila jumlahnya >= batas, tolak dan hitung berapa detik lagi
 * sampai catatan tertua keluar jendela (minimal 1); (4) selain itu catat waktu sekarang dan izinkan.
 * Kalau diubah: batas terlalu rendah membuat worker kena 429 saat pencarian padat; Map tanpa pembersihan bisa membengkak.
 */
export function createMcpRateLimiter(
  maxRequests: number = DEFAULT_MCP_RATE_LIMIT.maxRequests,  // batas permintaan per jendela waktu
  windowMs: number = DEFAULT_MCP_RATE_LIMIT.windowMs,  // lebar jendela dalam milidetik
) {
  // Peta kunci pemanggil ke daftar waktu permintaannya; hidup di memori proses ini.
  const hits = new Map<string, number[]>()
  // Kembalikan fungsi pembatas: menerima kunci pemanggil dan waktu sekarang.
  return (key: string, now: number = Date.now()): { allowed: true } | { allowed: false; retryAfterSec: number } => {
    // Batas waktu: permintaan yang lebih lama dari ini sudah keluar dari jendela.
    const cutoff = now - windowMs
    // Bersihkan peta bila terlalu besar (lebih dari 1000 kunci) supaya memori tidak membengkak.
    if (hits.size > 1000) {
      // Telusuri tiap kunci.
      for (const [k, ts] of hits) {
        if (ts.every((t) => t <= cutoff)) hits.delete(k)  // semua catatannya sudah kedaluwarsa: hapus kuncinya
      }
    }  // akhir: if (hits.size > 1000)
    // Catatan permintaan pemanggil ini yang masih di dalam jendela.
    const recent = (hits.get(key) ?? []).filter((t) => t > cutoff)
    // Sudah mencapai batas: tolak.
    if (recent.length >= maxRequests) {
      hits.set(key, recent)  // simpan catatan yang sudah disaring
      const oldest = recent[0] ?? now  // permintaan tertua di jendela
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))  // hitung berapa detik lagi sampai ada slot kosong (minimal 1)
      return { allowed: false, retryAfterSec }  // tolak dan beri tahu berapa detik menunggu
    }  // akhir: if (recent.length >= maxRequests)
    // Masih di bawah batas: catat permintaan ini.
    recent.push(now)
    hits.set(key, recent)  // simpan kembali
    return { allowed: true }  // izinkan
  }  // akhir: return (key: string, now: number = Date.now()): { allow...
}  // akhir: 

// Pembungkus jawaban tool sesuai format MCP: daftar `content` berisi satu blok teks yang isinya JSON (`null, 2` = dirapikan dengan indentasi 2 spasi). `'text' as const` menyempitkan tipe menjadi literal 'text'.
const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })

/**
 * Membuat satu instance server MCP lengkap dengan empat tool.
 * Tool: (1) `list_platforms` = daftar sumber; (2) `search_jobs` = cari di satu sumber (sumber ATS wajib `company`); (3) `search_all_platforms` = agregasi lintas sumber; (4) `get_job_details` = detail satu lowongan.
 * Skema argumen memakai zod, termasuk batas: `limit` 1..50, maksimal 10 platform, `limitPerSource` 1..25, maksimal 20 perusahaan per platform dan 30 skill (mencegah satu panggilan memicu ratusan permintaan keluar).
 * Bila platform tidak dikenal, jawaban `isError: true`. Efek samping: tool memanggil situs portal lewat klien (jaringan keluar); tidak menulis database.
 */
export function buildServer(): McpServer {
  // Buat server MCP bernama applify-jobs.
  const server = new McpServer({ name: 'applify-jobs', version: '1.0.0' })

  // Tool pertama: list_platforms (tanpa argumen).
  server.registerTool(
    'list_platforms',  // nama tool
    {  // metadata tool
      title: 'Daftar sumber lowongan',  // judul
      description: 'Daftar sumber lowongan yang didukung Applify beserta jenisnya (ats/board/browser) dan papan perusahaan default.',  // deskripsi untuk agen AI
      inputSchema: {},  // tanpa argumen
    },
    async () => json(mcpRegistry.describe()),  // kembalikan daftar sumber dari registry sebagai JSON
  )  // akhir: server.registerTool

  // Tool kedua: search_jobs (cari lowongan di satu sumber).
  server.registerTool(
    'search_jobs',  // nama tool
    {  // metadata tool
      title: 'Cari lowongan di satu sumber',  // judul
      description:  // deskripsi untuk agen AI
        'Cari lowongan di satu sumber. Sumber ATS (greenhouse, lever, ashby, workable, smartrecruiters, breezy, teamtailor, manatal) wajib diberi `company` (slug papan karier).',
      inputSchema: {  // skema argumen (zod)
        platform: z.string().describe('id sumber, mis. kalibrr, jobstreet, glints, greenhouse'),  // id sumber (wajib)
        keywords: z.string().optional(),  // kata kunci (opsional)
        location: z.string().optional(),  // lokasi (opsional)
        company: z.string().optional().describe('slug papan karier untuk sumber ATS'),  // slug papan karier untuk sumber ATS
        limit: z.number().int().min(1).max(MAX_MCP_SINGLE_LIMIT).optional(),  // batas jumlah lowongan, 1 sampai 50
      },
    },
    // Handler tool: menerima argumen yang sudah divalidasi zod.
    async ({ platform, keywords, location, company, limit }) => {
      // Ambil klien sumber dari registry (nama platform huruf kecil).
      const client = mcpRegistry.get(platform.toLowerCase())
      // Sumber tidak dikenal: kembalikan galat dengan penanda isError.
      if (!client) return { ...json({ success: false, error: `sumber tidak dikenal: ${platform}` }), isError: true }
      // Jalankan pencarian di klien itu.
      const res = await client.searchJobs({ keywords, location, company, limit })
      // Kembalikan hasil sebagai JSON; isError bernilai true bila pencarian gagal.
      return { ...json(res), isError: !res.success }
    },  // akhir: async ({ platform, keywords, location, company, limit }...
  )  // akhir: server.registerTool

  // Tool ketiga: search_all_platforms (agregasi lintas sumber).
  server.registerTool(
    'search_all_platforms',  // nama tool
    {  // metadata tool
      title: 'Agregasi lowongan lintas sumber',  // judul
      description:  // deskripsi untuk agen AI
        'Agregasi lowongan dari banyak sumber sekaligus, filter lokasi (default Indonesia atau remote), hapus duplikat, dan urutkan dengan skor relevansi weighted keyword overlap (0-100).',
      inputSchema: {  // skema argumen (zod)
        keywords: z.string().optional(),  // kata kunci
        location: z.string().optional().describe("default 'Indonesia, Remote' (Indonesia atau remote yang tidak dibatasi ke negara lain); 'any' untuk tanpa filter"),  // lokasi (bawaan Indonesia atau remote)
        platforms: z.array(z.string()).max(MAX_MCP_PLATFORMS).optional().describe('default semua sumber non-browser (maks 10)'),  // daftar sumber, maksimal 10
        companies: z.record(z.string(), z.array(z.string()).max(20)).optional().describe('override papan ATS, mis. {"greenhouse":["acommerce"]}'),  // papan ATS pengganti (peta nama sumber ke daftar slug)
        skills: z.array(z.string()).max(30).optional().describe('skill kandidat untuk pembobotan relevansi'),  // skill kandidat untuk bobot relevansi
        limitPerSource: z.number().int().min(1).max(MAX_MCP_LIMIT_PER_SOURCE).optional(),  // batas per sumber, 1 sampai 25
      },
    },
    // Handler tool: jalankan agregasi lintas sumber (aggregateJobs di services/job-aggregation.service.ts) lalu
    // kembalikan JSON.
    async (args) => json(await aggregateJobs(args)),
  )  // akhir: server.registerTool

  // Tool keempat: get_job_details (detail satu lowongan).
  server.registerTool(
    'get_job_details',  // nama tool
    {  // metadata tool
      title: 'Detail lowongan',  // judul
      description: 'Ambil detail satu lowongan dari sumber yang mendukung (greenhouse, lever, smartrecruiters memerlukan company).',  // deskripsi untuk agen AI
      inputSchema: {  // skema argumen (zod)
        platform: z.string(),  // id sumber
        jobId: z.string(),  // id lowongan
        company: z.string().optional(),  // slug perusahaan (untuk sumber ATS)
      },
    },
    // Handler tool: menerima argumen yang sudah divalidasi zod.
    async ({ platform, jobId, company }) => {
      // Ambil klien sumber dari registry.
      const client = mcpRegistry.get(platform.toLowerCase())
      // Sumber tidak dikenal: kembalikan galat dengan penanda isError.
      if (!client) return { ...json({ success: false, error: `sumber tidak dikenal: ${platform}` }), isError: true }
      // Ambil detail lowongan dari klien itu.
      const res = await client.getJobDetails(jobId, company)
      // Kembalikan hasil sebagai JSON; isError bernilai true bila gagal.
      return { ...json(res), isError: !res.success }
    },  // akhir: async ({ platform, jobId, company }) =>
  )  // akhir: server.registerTool

  // Kembalikan server yang sudah berisi empat tool.
  return server
}  // akhir: export function buildServer(): McpServer

/**
 * Membaca badan permintaan HTTP sebagai JSON, dengan dua pengaman: batas ukuran dan batas waktu.
 * Langkah: (1) bila header Content-Length sudah melebihi batas, tolak 413 dan buang sisa data (`req.resume()`); (2) kumpulkan potongan (`chunks`) sambil menghitung total byte; lewat batas -> 413; (3) pasang timer (`timeoutMs`, `unref` agar tidak menahan proses) yang menolak 408 dan memutus koneksi;
 * (4) saat selesai, gabungkan potongan, kosong -> `undefined`, selain itu `JSON.parse` (gagal -> 400). `finish` memastikan hanya sekali selesai dan melepas semua listener (pembersihan).
 * Nilai kembali: Promise berisi data JSON atau undefined.
 */
async function readBody(
  req: IncomingMessage,  // permintaan HTTP masuk
  maxBytes: number = MAX_MCP_BODY_BYTES,  // batas ukuran badan (byte)
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,  // batas waktu baca (ms)
): Promise<any> {  // hasil: isi JSON yang sudah di-parse
  // Panjang badan yang diumumkan klien lewat header content-length.
  const declaredLength = Number(req.headers['content-length'])
  // Sudah melebihi batas: tolak lebih awal tanpa membaca.
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    // Buang sisa data permintaan agar koneksi tidak menggantung.
    req.resume()
    // Lempar galat 413 (badan terlalu besar).
    throw new HttpBodyError(413, `Request body exceeds ${maxBytes} bytes`)
  }  // akhir: if (Number.isFinite(declaredLength) && declaredLength >...
  // Bungkus pembacaan dalam Promise: selesai lewat resolve, gagal lewat reject.
  return new Promise((resolve, reject) => {
    // Kumpulan potongan data yang diterima.
    const chunks: Buffer[] = []
    // Total byte yang sudah diterima.
    let totalBytes = 0
    // Penanda sudah selesai (supaya hanya sekali).
    let done = false

    // Fungsi penutup: menjalankan aksi akhir sekali saja dan membersihkan timer serta pendengar.
    const finish = (fn: () => void) => {
      // Sudah selesai: abaikan panggilan berikutnya.
      if (done) return
      // Tandai selesai.
      done = true
      // Hentikan timer batas waktu.
      clearTimeout(timer)
      req.off('data', onData)  // lepas pendengar data
      req.off('end', onEnd)  // lepas pendengar end
      req.off('error', onError)  // lepas pendengar error
      // Jalankan aksi akhir (resolve atau reject).
      fn()
    }  // akhir: const finish = (fn: () => void) =>

    // Timer batas waktu baca badan.
    const timer = setTimeout(() => {
      // Bila waktu habis, akhiri dengan galat.
      finish(() => {
        req.destroy()  // putuskan koneksi
        reject(new HttpBodyError(408, 'Request body read timeout'))  // tolak dengan galat 408 (timeout)
      })
    }, timeoutMs)  // lama batas waktu
    // Jangan biarkan timer menahan proses tetap hidup.
    timer.unref?.()

    // Pendengar tiap potongan data.
    const onData = (chunk: Buffer | string) => {
      // Ubah potongan ke Buffer bila berupa teks.
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      // Tambah total byte.
      totalBytes += buf.length
      // Melebihi batas selama pembacaan: tolak 413.
      if (totalBytes > maxBytes) {
        finish(() => {  // akhiri dengan aksi berikut
          req.resume()  // buang sisa data
          reject(new HttpBodyError(413, `Request body exceeds ${maxBytes} bytes`))  // tolak dengan galat 413
        })
        // Berhenti memproses potongan ini.
        return
      }  // akhir: if (totalBytes > maxBytes)
      // Simpan potongan.
      chunks.push(buf)
    }  // akhir: const onData = (chunk: Buffer | string) =>

    // Pendengar akhir data.
    const onEnd = () => {
      finish(() => {  // selesaikan
        // Gabungkan semua potongan menjadi teks UTF-8.
        const raw = Buffer.concat(chunks).toString('utf8')
        // Badan kosong: selesai dengan undefined.
        if (!raw) {
          resolve(undefined)  // selesai tanpa isi
          return  // keluar
        }
        // Parse JSON.
        try {
          resolve(JSON.parse(raw))  // berhasil: kembalikan objeknya
        // JSON tidak sah: tolak 400.
        } catch {
          reject(new HttpBodyError(400, 'Invalid JSON body'))  // galat 400 (JSON tidak sah)
        }
      })
    }  // akhir: const onEnd = () =>

    // Pendengar galat stream.
    const onError = (err: Error) => {
      finish(() => reject(err))  // tolak dengan galat itu
    }

    // Pasang pendengar data.
    req.on('data', onData)
    // Pasang pendengar akhir data.
    req.on('end', onEnd)
    // Pasang pendengar galat.
    req.on('error', onError)
  })  // akhir: return new Promise((resolve, reject) =>
}

// Opsi server HTTP; semuanya opsional, hanya dipakai tes atau konfigurasi khusus. Bila kosong, nilai dibaca dari env APPLIFY_JOBS_MCP_*.
export interface McpHttpOptions {
  host?: string  // host tempat server diikat
  token?: string  // token rahasia agar hanya pemanggil sah yang masuk
  maxBodyBytes?: number  // batas ukuran badan (byte)
  bodyReadTimeoutMs?: number  // batas waktu baca badan (ms)
  allowedHosts?: ReadonlySet<string>  // daftar host yang diizinkan
  allowedOrigins?: ReadonlySet<string>  // daftar origin yang diizinkan
  rateLimit?: { maxRequests: number; windowMs: number }  // batas laju khusus (dipakai tes)
}  // akhir: export interface McpHttpOptions

/**
 * Membuat server HTTP Node untuk endpoint /mcp dan /health, lengkap dengan pengamanan.
 * Langkah penyiapan: (1) tentukan host dan token; host non-loopback tanpa token -> lempar galat; (2) hitung batas ukuran, batas waktu, daftar host dan origin yang diizinkan (host tempat mengikat ikut diizinkan kecuali 0.0.0.0 atau ::); (3) buat dua pembatas laju (loopback dan remote).
 * Urutan pemeriksaan per request: URL sah (400) -> /health (200) -> path /mcp (404) -> Origin (403) -> Host (403) -> method POST (405) -> token (401) -> rate limit (429) -> baca badan, bangun server + transport, tangani (galat: HttpBodyError sesuai statusnya, lainnya 500).
 * Kode galat JSON-RPC yang dipakai: -32600 (request tidak sah), -32001 (ditolak), -32000 (metode tidak diizinkan), -32002 (terlalu banyak request), -32700 (gagal membaca), -32603 (galat internal).
 * Kunci pembatas laju (`callerKey`): hash token bila ada, kalau tidak alamat IP socket.
 * Kalau diubah: melonggarkan pemeriksaan Host/Origin membuka server ke serangan DNS rebinding; menghapus token wajib untuk non-loopback membuka server tanpa autentikasi ke jaringan.
 */
export function createMcpHttpServer(opts: McpHttpOptions = {}): Server {
  // Host: dari opsi, lalu env, lalu bawaan 127.0.0.1.
  const host = (opts.host ?? process.env.APPLIFY_JOBS_MCP_HOST ?? DEFAULT_MCP_HOST).trim() || DEFAULT_MCP_HOST
  // Token: dari opsi atau env; kosong bila tidak ada.
  const token = (opts.token ?? process.env.APPLIFY_JOBS_MCP_TOKEN ?? '').trim()
  // Host bukan loopback tanpa token berbahaya: server menolak dibuat.
  if (!isLoopbackHost(host) && !token) {
    // Lempar galat saat startup.
    throw new Error(
      `[applify-jobs-mcp] Binding ke host non-loopback (${host}) wajib menyertakan APPLIFY_JOBS_MCP_TOKEN.`,  // pesan galat
    )
  }  // akhir: if (!isLoopbackHost(host) && !token)

  // Batas ukuran badan: dari opsi atau bawaan.
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_MCP_BODY_BYTES
  // Batas waktu baca badan: dari opsi atau bawaan.
  const bodyReadTimeoutMs = opts.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS
  // Host yang diizinkan: dari opsi atau env.
  const configuredHosts = opts.allowedHosts ?? parseCsvSet(process.env.APPLIFY_JOBS_MCP_ALLOWED_HOSTS)
  // Salin ke Set baru agar bisa ditambah.
  const allowedHosts = new Set(configuredHosts)
  // Host tempat server diikat, huruf kecil.
  const normalizedBoundHost = host.toLowerCase()
  // Bila bukan alamat wildcard (0.0.0.0 atau ::), host itu ikut diizinkan.
  if (normalizedBoundHost !== '0.0.0.0' && normalizedBoundHost !== '::' && normalizedBoundHost !== '[::]') {
    allowedHosts.add(normalizedBoundHost)  // tambahkan host ke daftar izin
  }
  // Origin yang diizinkan: dari opsi atau env.
  const allowedOrigins = opts.allowedOrigins ?? parseCsvSet(process.env.APPLIFY_JOBS_MCP_ALLOWED_ORIGINS)
  // opts.rateLimit (eksplisit, dipakai tes) berlaku untuk semua pemanggil; selain itu batas dipilih menurut env dan asal pemanggil.
  const rateLimits = opts.rateLimit ? { loopback: opts.rateLimit, remote: opts.rateLimit } : resolveMcpRateLimits()
  // Pembatas laju untuk pemanggil loopback.
  const checkLoopbackRate = createMcpRateLimiter(rateLimits.loopback.maxRequests, rateLimits.loopback.windowMs)
  // Pembatas laju untuk pemanggil luar.
  const checkRemoteRate = createMcpRateLimiter(rateLimits.remote.maxRequests, rateLimits.remote.windowMs)

  // `createServer(callback)` : callback dipanggil untuk SETIAP permintaan HTTP; di dalamnya `res.writeHead(status, headers).end(body)` mengirim jawaban. Berbeda dengan Fastify, tidak ada router atau hook; semua pemeriksaan berurutan di fungsi ini.
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // URL permintaan yang akan di-parse.
    let url: URL
    // Parse URL dibungkus try karena `req.url` bisa tidak sah.
    try {
      // Parse dengan alamat dasar tiruan supaya URL relatif bisa dibaca.
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // URL tidak sah:
    } catch {
      // Balas 400 dengan galat JSON-RPC.
      res.writeHead(400, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid request URL' }, id: null }),  // isi galat JSON-RPC
      )
      return  // selesai
    }  // akhir: catch
    // Rute /health: cek hidup tanpa autentikasi.
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', server: 'applify-jobs-mcp' }))  // balas 200 status ok
      return  // selesai
    }
    // Selain /mcp: balas 404.
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end('not found')  // 404 not found
      return  // selesai
    }
    // Origin tidak diizinkan (perlindungan dari browser): balas 403.
    if (!isAllowedOriginHeader(req.headers.origin, allowedOrigins)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(  // 403 Forbidden
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Forbidden Origin' }, id: null }),  // isi galat
      )
      return  // selesai
    }  // akhir: if (!isAllowedOriginHeader(req.headers.origin, allowedO...
    // Host tidak diizinkan (perlindungan DNS rebinding): balas 403.
    if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end(  // 403 Forbidden
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Forbidden Host' }, id: null }),  // isi galat
      )
      return  // selesai
    }  // akhir: if (!isAllowedHostHeader(req.headers.host, allowedHosts))
    // Metode bukan POST: balas 405 (server tanpa sesi tidak butuh GET atau DELETE).
    if (req.method !== 'POST') {
      // Mode stateless: tidak ada stream SSE/sesi yang perlu dibuka lewat GET/DELETE.
      res.writeHead(405, { 'content-type': 'application/json' }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null }),  // isi galat JSON-RPC
      )
      return  // selesai
    }  // akhir: if (req.method !== 'POST')

    // Ambil token dari permintaan.
    const providedToken = extractRequestToken(req)
    // Bila server memakai token:
    if (token) {
      // Token tidak ada atau salah (dibandingkan dalam waktu konstan): balas 401.
      if (!providedToken || !tokensEqual(providedToken, token)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(  // 401 Unauthorized
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null }),  // isi galat
        )
        return  // selesai
      }  // akhir: if (!providedToken || !tokensEqual(providedToken, token))
    }  // akhir: if (token)

    // Kunci pembatas laju: hash token (16 karakter pertama) bila ada token, kalau tidak alamat IP.
    const callerKey = providedToken
      ? `tok:${crypto.createHash('sha256').update(providedToken).digest('hex').slice(0, 16)}`  // token: hash
      : `ip:${req.socket.remoteAddress ?? 'unknown'}`  // tanpa token: alamat IP
    // Memilih pembatas sesuai asal alamat socket (loopback = worker lokal dengan batas lebih longgar), lalu langsung memanggilnya dengan `callerKey`. `'retryAfterSec' in rate` di bawah = type guard pembeda hasil ditolak vs diizinkan.
    const rate = (isLoopbackAddress(req.socket.remoteAddress) ? checkLoopbackRate : checkRemoteRate)(callerKey)
    // Pembatas menolak: balas 429 dengan header retry-after.
    if ('retryAfterSec' in rate) {
      res.writeHead(429, {  // 429 Too Many Requests
        'content-type': 'application/json',  // tipe isi
        'retry-after': String(rate.retryAfterSec),  // detik menunggu
      }).end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32002, message: 'Too many requests' }, id: null }),  // isi galat
      )
      return  // selesai
    }  // akhir: if ('retryAfterSec' in rate)

    // Proses permintaan MCP dibungkus try.
    try {
      // Baca badan JSON dengan batas ukuran dan waktu.
      const body = await readBody(req, maxBodyBytes, bodyReadTimeoutMs)
      // Buat server MCP baru untuk permintaan ini (mode tanpa sesi).
      const server = buildServer()
      // Buat transport HTTP tanpa sesi.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      // Saat koneksi selesai atau terputus, tutup transport dan server MCP agar tidak bocor memori (setiap request punya pasangan baru).
      res.on('close', () => {
        transport.close()  // tutup transport
        server.close()  // tutup server
      })
      // Hubungkan server ke transport.
      await server.connect(transport)
      // Serahkan permintaan ke transport untuk dijawab.
      await transport.handleRequest(req, res, body)
    // Tangkap galat dari proses di atas.
    } catch (err: any) {
      // Hanya bila header respons belum terkirim.
      if (!res.headersSent) {
        // Galat badan (413, 408, atau 400): balas dengan status dari galat.
        if (err instanceof HttpBodyError) {
          res.writeHead(err.statusCode, { 'content-type': 'application/json' }).end(  // status dari galat
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message }, id: null }),  // isi galat JSON-RPC
          )
          return  // selesai
        }  // akhir: if (err instanceof HttpBodyError)
        // Galat lain: balas 500.
        res.writeHead(500, { 'content-type': 'application/json' }).end(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: err?.message ?? 'internal error' }, id: null }),  // isi galat JSON-RPC
        )
      }  // akhir: if (!res.headersSent)
    }  // akhir: catch (err: any)
  })  // akhir: return createServer(async (req: IncomingMessage, res: S...
}  // akhir: export function createMcpHttpServer(opts: McpHttpOption...

/**
 * Membuat server HTTP lalu mendengarkan di `host:port`. Parameter: `port`, `host` (bawaan dari env atau 127.0.0.1). Nilai kembali: server yang sudah mendengarkan.
 * Bungkus `Promise` manual: menolak bila ada event `error` (mis. port sudah dipakai), selesai saat `listen` berhasil. Pesan siap dicatat ke stderr (stdout dipakai MCP stdio untuk data).
 */
export async function startHttp(port: number, host: string = process.env.APPLIFY_JOBS_MCP_HOST || DEFAULT_MCP_HOST) {
  // Buat server HTTP dengan pengamanan.
  const http = createMcpHttpServer({ host })
  // Tunggu sampai server mulai mendengarkan.
  await new Promise<void>((resolve, reject) => {
    // Galat saat listen: tolak Promise.
    http.once('error', reject)
    // Mulai mendengarkan di host dan port.
    http.listen(port, host, () => {
      console.error(`[applify-jobs-mcp] Streamable HTTP siap di http://${host}:${port}/mcp`)  // catat alamat endpoint ke stderr (stdout dipakai mode stdio)
      resolve()  // selesai
    })
  })  // akhir: await new Promise<void>((resolve, reject) =>
  // Kembalikan server yang sudah mendengarkan.
  return http
}  // akhir: export async function startHttp(port: number, host: str...

/**
 * Titik masuk saat file dijalankan langsung. Dengan argumen `--http` menjalankan server HTTP (port dari APPLIFY_JOBS_MCP_PORT, bawaan 8090); tanpa itu menjalankan mode stdio. Log memakai `console.error` (stderr) karena stdout dipakai untuk protokol MCP.
 */
async function main() {
  // Argumen --http: jalankan mode HTTP.
  if (process.argv.includes('--http')) {
    await startHttp(Number(process.env.APPLIFY_JOBS_MCP_PORT) || 8090)  // port dari env (bawaan 8090)
  // Selain itu: mode stdio.
  } else {
    // Bangun server MCP.
    const server = buildServer()
    // Hubungkan ke transport stdio (bicara lewat input dan output standar).
    await server.connect(new StdioServerTransport())
    console.error('[applify-jobs-mcp] berjalan via stdio')  // catat ke stderr
  }  // akhir: else
}  // akhir: async function main()

// Penjaga "dijalankan langsung": regex `/mcp[\\/]server\.(ts|js)$/` mencocokkan path skrip yang dieksekusi (pemisah `\` atau `/` agar jalan di Windows dan macOS). Tanpa ini, meng-import file ini dari tes akan langsung menyalakan server.
// Jalankan hanya bila file ini dieksekusi langsung (bukan saat di-import oleh test).
const invokedDirectly = process.argv[1] && /mcp[\\/]server\.(ts|js)$/.test(process.argv[1])
// Hanya bila file ini dijalankan langsung.
if (invokedDirectly) {
  // Jalankan main; tangkap kegagalan start.
  main().catch((err) => {
    console.error('[applify-jobs-mcp] gagal start:', err)  // catat galat
    process.exit(1)  // keluar dengan kode 1
  })
}  // akhir: if (invokedDirectly)
