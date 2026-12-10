// Helper (bukan tes): menyalakan backend SUNGGUHAN di port acak terhadap Supabase tiruan, supaya tes integrasi memanggil HTTP asli tanpa menyentuh data production.
// Dipakai oleh tes di tests/integration/*.test.ts lewat `await import('../helpers/backendHarness.ts')`; memakai fakeSupabase.ts (database tiruan) dan offlineGuard.ts (pemblokir jaringan).
// Analogi Laravel: seperti `RefreshDatabase` + `$this->app` yang memakai database uji, tetapi di sini server HTTP-nya benar-benar jalan dan diakses lewat fetch.
// Pertanyaan penguji: "kenapa env disetel manual?" Jawab: api/index.ts membaca env saat dimuat, jadi semua env harus siap sebelum `import` terakhir; kunci AI dihapus supaya tes tidak pernah memanggil AI sungguhan.
import './offlineGuard.ts'  // memuat offlineGuard: memblokir DNS dan koneksi keluar sebelum kode lain berjalan
import net from 'node:net'  // net: dipakai mencari port kosong
import crypto from 'node:crypto'  // crypto: dipakai untuk dekripsi token seperti worker
import { startFakeSupabase, type FakeSupabase } from './fakeSupabase.ts'  // startFakeSupabase: menyalakan server Supabase tiruan; FakeSupabase = tipe objek kendalinya

/**
 * Menjalankan server backend SUNGGUHAN (api/index.ts: Fastify, authMiddleware, rute, services, klien supabase-js)
 * terhadap Supabase tiruan strik (fakeSupabase.ts) di 127.0.0.1. Yang dipanggil tes adalah HTTP sungguhan.
 *
 * Aturan keselamatan, ditegakkan di sini:
 *   - SUPABASE_URL selalu alamat tiruan lokal. Berkas .env tidak dimuat (DOTENV_CONFIG_PATH menunjuk ke berkas yang tidak ada).
 *   - fetch hanya boleh ke 127.0.0.1 / localhost; lainnya melempar. Kunci AI dan Telegram dihapus dari env.
 *   - Supabase production (dreexbadvlxufkrvvwrq) tidak pernah disentuh: tidak ada URL atau kunci sungguhan di proses ini.
 *
 * Berkas ini dimuat dengan top-level await, jadi berkas tes cukup `await import('../helpers/backendHarness.ts')`.
 */

export const USER_A = { id: '11111111-1111-4111-8111-111111111111', email: 'budi.uji@contoh.test', token: 'token-user-a' }  // user uji A (id, email, token palsu); token dipakai sebagai header Authorization
export const USER_B = { id: '22222222-2222-4222-8222-222222222222', email: 'sari.uji@contoh.test', token: 'token-user-b' }  // user uji B untuk tes lintas user (misalnya akses data milik orang lain)

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]'])  // satu-satunya host yang boleh dihubungi tes (loopback)
const realFetch = globalThis.fetch  // simpan fetch asli sebelum diganti
// Ganti fetch global: request ke selain loopback dilempar sebagai error, supaya tes tidak bisa memanggil layanan luar.
globalThis.fetch = (async (input: any, init?: any) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)  // ambil host dari input fetch (string, URL, atau Request)
  if (!LOCAL.has(u.hostname)) throw new Error(`integration harness: outbound request to ${u.hostname} blocked`)  // host selain loopback diblokir
  return realFetch(input, init)  // host aman: teruskan ke fetch asli
}) as typeof fetch

// Mencari port TCP kosong: buka server di port 0 (OS memilihkan), catat nomornya, lalu tutup.
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {  // dibungkus Promise karena net memakai callback
    const s = net.createServer()  // server sementara
    s.once('error', reject)  // error saat listen -> reject
    s.listen(0, '127.0.0.1', () => {  // listen di port 0 pada loopback
      const port = (s.address() as net.AddressInfo).port  // baca nomor port yang diberikan OS
      s.close(() => resolve(port))  // tutup server sementara lalu kembalikan nomor port
    })
  })
}

export const fake: FakeSupabase = await startFakeSupabase()  // nyalakan Supabase tiruan (top-level await: file ini baru selesai dimuat setelah server siap)
fake.addUser(USER_A.token, { id: USER_A.id, email: USER_A.email })  // daftarkan user A: token -> identitas
fake.addUser(USER_B.token, { id: USER_B.id, email: USER_B.email })  // daftarkan user B

const port = await freePort()  // port bebas untuk backend
export const BASE = `http://127.0.0.1:${port}`  // alamat dasar yang dipakai semua tes

process.env.DOTENV_CONFIG_PATH = '/nonexistent/applify-integration.env'  // env dotenv diarahkan ke file yang tidak ada supaya .env asli tidak ikut terbaca
process.env.SUPABASE_URL = fake.url  // backend memakai URL Supabase tiruan
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-not-real'  // kunci service role palsu
process.env.PORT = String(port)  // port backend
process.env.NODE_ENV = 'production' // log JSON polos, bukan pino-pretty
process.env.FRONTEND_URL = 'http://127.0.0.1:5173'  // FRONTEND_URL untuk CORS
process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'integration-test-key-not-real'  // kunci enkripsi token OAuth khusus tes
// Hapus semua kunci AI, Telegram, dan Langfuse dari env supaya tidak ada panggilan layanan luar.
for (const k of [
  'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'NUMES_API_KEY', 'NUMES_API_KEY_2', 'NUMES_API_KEY_3', 'NUMES_API_KEY_4', 'NUMES_API_KEY_5', 'NUMES_API_KEYS', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
  'LANGFUSE_SECRET_KEY', 'LANGFUSE_PUBLIC_KEY', 'SESSION_ENCRYPTION_KEY',
]) delete process.env[k]  // hapus tiap variabel di daftar

await import('../../api/index.ts')  // muat server backend sungguhan (menjalankan api/index.ts sampai listen)

// Tunggu sampai /health menjawab OK (maksimal 20 detik).
// Tunggu server siap.
{
  const end = Date.now() + 20_000  // batas waktu tunggu
  for (;;) {  // loop tanpa akhir sampai berhasil atau lewat batas
    try {  // coba ke /health
      const r = await fetch(`${BASE}/health`)  // fetch ke /health
      if (r.ok) break  // server siap: keluar loop
    } catch {
      /* belum siap */
    }
    if (Date.now() > end) throw new Error('backend did not start')  // lewat batas: gagal dengan pesan jelas
    await new Promise((r) => setTimeout(r, 100))  // tunggu 100 ms lalu coba lagi
  }
}

// Bentuk hasil panggilan api(): status HTTP, body hasil parse, dan teks mentah.
export interface ApiResult<T = any> {
  status: number
  body: T
  text: string
}

// api(): helper kirim request ke backend. Default memakai user A; `user: null` berarti tanpa Authorization (tes 401).
export async function api<T = any>(
  method: string,
  path: string,
  opts: { user?: { token: string } | null; body?: unknown; rawBody?: string } = {}
): Promise<ApiResult<T>> {
  const user = opts.user === undefined ? USER_A : opts.user  // pilih user: undefined -> A, null -> anonim, lainnya sesuai argumen
  const headers: Record<string, string> = {}  // header request
  if (user) headers.authorization = `Bearer ${user.token}`  // Authorization: Bearer <token> bila ada user
  let body: string | undefined  // isi body (string)
  if (opts.rawBody !== undefined) {  // rawBody dikirim apa adanya (untuk tes JSON rusak)
    body = opts.rawBody
    headers['content-type'] = 'application/json'  // tandai content-type JSON
  } else if (opts.body !== undefined) {  // body objek di-JSON-kan
    body = JSON.stringify(opts.body)
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body })  // kirim request ke backend sungguhan
  const text = await res.text()  // baca teks balasan
  let parsed: any = text  // default: pakai teks mentah bila bukan JSON
  try {
    parsed = text ? JSON.parse(text) : null  // parse JSON (null bila kosong)
  } catch {
    /* bukan JSON */
  }
  return { status: res.status, body: parsed, text }  // kembalikan status, body, dan teks
}

// decryptLikeWorker: dekripsi token terenkripsi AES-256-GCM dengan format yang sama dengan worker (12 byte IV, 16 byte tag, lalu ciphertext).
// Tes memakainya untuk membuktikan token yang disimpan backend bisa dibuka worker (kontrak lintas repo).
/** Dekripsi format token-crypto (iv 12 + tag 16 + ciphertext, base64), sama dengan worker/src/lib/crypto.ts. */
export function decryptLikeWorker(b64: string): string {
  const key = crypto.createHash('sha256').update(process.env.OAUTH_TOKEN_ENCRYPTION_KEY!).digest()  // kunci 32 byte diturunkan dari env lewat SHA-256
  const buf = Buffer.from(b64, 'base64')  // decode base64 menjadi byte
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))  // buat decipher memakai IV (12 byte pertama)
  d.setAuthTag(buf.subarray(12, 28))  // pasang auth tag (16 byte berikutnya)
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')  // dekripsi sisa byte dan kembalikan teks UTF-8
}

let n = 0  // penghitung untuk UUID berurutan
/** UUID deterministik per awalan, supaya baris seed mudah dibaca di pesan galat. */
export function uuid(prefix = 'a'): string {  // uuid(prefix): UUID palsu tetapi valid bentuknya, mudah dikenali di pesan error
  const hex = (++n).toString(16).padStart(12, '0')  // nomor urut jadi 12 digit heksadesimal
  const p = (prefix.replace(/[^0-9a-f]/gi, '') || 'a').padEnd(8, '0').slice(0, 8)  // awalan dibersihkan agar hanya karakter heksadesimal, 8 karakter
  return `${p}-0000-4000-8000-${hex}`  // format UUID versi 4
}

export const future = (ms = 3_600_000) => new Date(Date.now() + ms).toISOString()  // waktu depan (ISO) untuk kolom kedaluwarsa
export const past = (ms = 60_000) => new Date(Date.now() - ms).toISOString()  // waktu lampau (ISO)

/** Pasang baris dasar untuk satu pengguna: lowongan, lamaran draf, dan persetujuan. */
// seedApproval: menanam satu set baris dasar (lowongan, lamaran draf, persetujuan approved) milik satu user; bagian bisa ditimpa lewat `over`.
export function seedApproval(over: { approval?: Record<string, any>; application?: Record<string, any>; job?: Record<string, any>; user?: { id: string } } = {}) {
  const user = over.user ?? USER_A  // user default A
  const jobId = uuid('b0b0')  // id lowongan
  const appId = uuid('a99')  // id lamaran
  const approvalId = uuid('a77')  // id persetujuan
  fake.seed('jobs', { id: jobId, title: 'Backend Engineer', company: 'Fixture Co', platform_source: 'greenhouse', external_url: 'https://boards.greenhouse.io/fixture/jobs/1', ...over.job })  // tanam lowongan Greenhouse palsu
  fake.seed('ai_applications', { id: appId, user_id: user.id, job_id: jobId, status: 'ready', cover_letter: 'Surat awal', ...over.application })  // tanam lamaran milik user dengan status ready
  fake.seed('approval_requests', {  // tanam persetujuan approved yang masih berlaku
    id: approvalId, user_id: user.id, job_id: jobId, application_id: appId, job_title: 'Backend Engineer', company: 'Fixture Co',
    platform: 'greenhouse', cover_letter: 'Surat awal', status: 'approved', expires_at: future(), ...over.approval,
  })
  return { jobId, appId, approvalId }  // kembalikan id-id untuk dipakai tes
}
