/**
 * services/agent-model.ts: adaptor yang memanggil model AI (Claude) untuk loop agen ekstensi.
 *
 * PERAN FILE
 * Loop agen (services/agent-loop.ts) tidak tahu cara bicara ke penyedia AI; ia hanya memanggil fungsi `deps.model(req)`. File ini membuat fungsi itu:
 * mengubah `ModelRequest` (prompt sistem + riwayat pesan) menjadi permintaan HTTP ke endpoint Anthropic yang kompatibel dengan format OpenAI (`/v1/chat/completions`),
 * lalu mengubah balasannya menjadi `ModelReply` (teks + jumlah token bila ada). Galat jaringan/HTTP dibungkus `AgentModelError`.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/extension-agent.ts: `createAgentModel({ env })` dibuat sekali saat plugin rute dipasang, lalu hasilnya diteruskan ke
 *   `agentRunStep` (services/agent-run.service.ts) sebagai `deps.model` pada POST /api/extension/agent/step. Rute yang sama menangkap `AgentModelError` dan menjawab 503.
 * - File ini memanggil: services/ai-providers.ts (`premiumKeysFromEnv`, untuk membaca kunci Anthropic dari env) dan mengimpor TIPE dari services/agent-loop.ts.
 * - Pustaka luar: `axios` untuk HTTP.
 *
 * ANALOGI LARAVEL
 * Mirip class "Client" pembungkus API eksternal yang memakai `Http::withToken($key)->post($url, $body)`. Parameter `post` yang bisa diganti memungkinkan tes memakai HTTP palsu
 * (seperti `Http::fake()` di Laravel).
 *
 * DAFTAR ISI
 * - AGENT_MODEL, AGENT_MODEL_URL, AGENT_MODEL_TIMEOUT_MS: konstanta model, endpoint, batas waktu.
 * - AgentModelError: galat khusus dengan `code`.
 * - AgentModelPost / defaultPost: fungsi pengirim HTTP (bisa diganti saat tes).
 * - usageFrom(data): membaca jumlah token dari balasan.
 * - createAgentModel(opts): pabrik fungsi `model(req)`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kunci API disimpan di mana? Di env (`ANTHROPIC_API_KEY`) dan dibaca saat fungsi dipanggil; tidak pernah ditulis ke kode atau log di file ini. Bila tidak ada, dilempar `model_unconfigured`.
 * 2. Kenapa `max_tokens` dipaksa minimal 1600? Menurut komentar di kode, model Claude menghitung "penalaran tersembunyi" ke dalam `max_tokens`; batas kecil membuat jawaban kosong.
 * 3. Kenapa token dibaca dari balasan, bukan dihitung sendiri? Angka dari penyedia akurat; bila tidak ada, loop memperkirakan dan menandai `estimated_calls`.
 */
// axios = pustaka HTTP client populer untuk Node (mirip `Http` facade/Guzzle di Laravel). Dipakai untuk mengirim POST ke endpoint model.
import axios from 'axios'  // axios = klien HTTP (mirip `Http::post()` di Laravel); dipakai untuk memanggil API model
// `premiumKeysFromEnv(env)` dari ai-providers.ts: membaca `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, dan kunci Numes dari env; file ini hanya memakai `.anthropic`.
import { premiumKeysFromEnv } from './ai-providers.js'  // pembaca kunci API premium dari env (di sini hanya kunci Anthropic yang dipakai)
// Hanya tipe (hilang saat kompilasi): `ModelRequest` (permintaan ke model) dan `ModelReply` (balasan) didefinisikan di agent-loop.ts.
import type { ModelReply, ModelRequest } from './agent-loop.js'  // tipe permintaan dan balasan model, didefinisikan di services/agent-loop.ts

// STATUS REQ-048: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/agent-run-req048.test.ts) | E2E BELUM
/**
 * Adaptor model loop agen REQ-048: claude-sonnet-5-5 (keputusan Hans 3 Des) lewat endpoint Anthropic kompatibel OpenAI
 * yang sudah dipakai backend (`ai-providers.ts`). Pemakaian token dibaca dari `usage.prompt_tokens` dan
 * `usage.completion_tokens` jawaban; bila tidak ada, loop memperkirakan dan menandai `estimated_calls`.
 */

// Nama model yang dipakai loop agen. Kalau diubah: seluruh jalan agen berikutnya memakai model lain (biaya dan mutu berubah); nama harus dikenali endpoint Anthropic.
export const AGENT_MODEL = 'claude-sonnet-5-5'  // model agen: Claude Sonnet 5.5 (id `claude-sonnet-5-5`)
// Endpoint Anthropic yang kompatibel format OpenAI (`/v1/chat/completions`): bentuk body `{ model, messages, max_tokens }` dan balasan `choices[0].message.content`.
export const AGENT_MODEL_URL = 'https://api.anthropic.com/v1/chat/completions'  // endpoint Anthropic berformat OpenAI (`/v1/chat/completions`): kirim `{ model, messages, max_tokens }`, balasan di `choices[0].message.content`
// Batas waktu satu panggilan: 60 detik (`60_000`; garis bawah hanya pemisah ribuan).
export const AGENT_MODEL_TIMEOUT_MS = 60_000  // batas waktu satu panggilan: 60 detik

/**
 * AgentModelError: galat khusus pemanggilan model agen. `extends Error` = turunan class Error bawaan JavaScript. Properti `code` (mis. `model_unconfigured`, `model_http`)
 * dipakai rute untuk memetakan ke jawaban HTTP 503. `readonly` = hanya boleh diisi sekali (di constructor).
 * Dilempar oleh `createAgentModel` bila kunci tidak ada atau status HTTP bukan 2xx.
 */
export class AgentModelError extends Error {
  readonly code: string  // kode galat mesin (mis. model_unconfigured, model_http)
  constructor(code: string, message: string) {  // konstruktor menerima kode dan pesan
    super(message)  // panggil konstruktor `Error` dengan pesan
    this.code = code  // simpan kode galat
  }
}

// AgentModelPost: bentuk fungsi pengirim HTTP (url, body, config) yang mengembalikan `{ status, data }`. Dibuat sebagai antarmuka supaya tes bisa menyuntikkan fungsi palsu tanpa jaringan.
export interface AgentModelPost {
  (url: string, body: unknown, config: { headers: Record<string, string>; timeout: number }): Promise<{ status: number; data: any }>  // tanda tangan: url, badan, header + batas waktu; hasil status dan data
}

// Implementasi bawaan: `axios.post` dengan `validateStatus: () => true` = JANGAN melempar galat untuk status HTTP apa pun (axios biasanya melempar untuk non-2xx); status diperiksa manual di `createAgentModel`.
// `{ ...config, validateStatus }` = spread: menyalin properti config lalu menambah satu properti.
const defaultPost: AgentModelPost = (url, body, config) => axios.post(url, body, { ...config, validateStatus: () => true })  // pengirim bawaan: `axios.post` yang tidak melempar galat untuk status HTTP apa pun (status dicek manual)

/**
 * usageFrom: membaca jumlah token dari balasan penyedia.
 *
 * Parameter: `data` = isi balasan (bentuk tidak dipercaya, `any`). Nilai kembali: `{ inputTokens, outputTokens }` atau `undefined` bila tidak ada/tidak sah.
 * Langkah: ambil `data.usage`; token masukan dari `prompt_tokens` (gaya OpenAI) atau `input_tokens` (gaya Anthropic asli); keluaran dari `completion_tokens` atau `output_tokens`; `Number(...)` mengubah ke angka.
 * Nilai yang bukan bilangan bulat tak negatif dianggap tidak ada (`Number.isInteger`, cek `< 0`); `NaN` otomatis gagal di `isInteger`.
 * Efek samping: tidak ada. Kalau diubah: bila validasi dilonggarkan, angka aneh dari penyedia bisa merusak penghitungan anggaran token di agent-loop.ts.
 */
/** Petakan `usage` gaya OpenAI ke angka loop. Nilai yang bukan bilangan bulat tak negatif dianggap tidak ada. */
export function usageFrom(data: any): { inputTokens: number; outputTokens: number } | undefined {
  // `?.` (optional chaining) = bila `data` null/undefined hasilnya `undefined` tanpa galat; `??` (nullish coalescing) = pakai nilai kanan hanya bila kiri null/undefined.
  const u = data?.usage  // blok pemakaian token dari balasan (bisa tak ada)
  const inp = Number(u?.prompt_tokens ?? u?.input_tokens)  // token masukan: nama `prompt_tokens` (format OpenAI) atau `input_tokens` (format Anthropic)
  const out = Number(u?.completion_tokens ?? u?.output_tokens)  // token keluaran: `completion_tokens` atau `output_tokens`
  if (!Number.isInteger(inp) || !Number.isInteger(out) || inp < 0 || out < 0) return undefined  // bukan bilangan bulat tak negatif: tidak ada data pemakaian
  return { inputTokens: inp, outputTokens: out }  // kembalikan jumlah token masukan dan keluaran
}

/**
 * createAgentModel: pabrik yang mengembalikan fungsi `model(req)` untuk loop agen.
 *
 * Parameter `opts` (semua opsional, bawaan `{}`): `apiKey` (menimpa kunci dari env), `post` (pengirim HTTP pengganti, untuk tes), `env` (peta env; bawaan `process.env`).
 * Nilai kembali: `async function model(req: ModelRequest): Promise<ModelReply>`.
 *
 * Langkah kerja fungsi `model`:
 * 1. Tentukan kunci: `opts.apiKey` atau `premiumKeysFromEnv(env).anthropic`. Kosong: lempar `AgentModelError('model_unconfigured')`.
 * 2. Susun body: `model`, `messages` (pesan `system` di depan, disambung riwayat memakai spread), dan `max_tokens = max(req.maxTokens, 1600)`.
 * 3. POST ke `AGENT_MODEL_URL` dengan header `Authorization: Bearer <kunci>` dan timeout 60 detik.
 * 4. Status bukan 2xx: lempar `AgentModelError('model_http')` (hanya status, isi balasan tidak ikut agar tidak membocorkan data).
 * 5. Ambil teks dari `choices[0].message.content` (bukan string menjadi `''`) dan `usage` dari `usageFrom`; kembalikan `{ text, usage? }`.
 *
 * Efek samping: panggilan jaringan berbayar ke Anthropic. Kunci tidak ditulis ke log.
 * Kalau diubah: bila `Math.max(..., 1600)` dibuang, panggilan dengan `maxTokens` kecil bisa menghasilkan jawaban kosong (penalaran tersembunyi memakan jatah).
 */
export function createAgentModel(opts: { apiKey?: string; post?: AgentModelPost; env?: Record<string, string | undefined> } = {}) {
  const post = opts.post ?? defaultPost  // pengirim: dari opsi (tes) atau bawaan `axios`
  // Fungsi dalam (closure) menangkap `post` dan `opts` dari pabrik, sehingga kunci dibaca lagi di setiap panggilan (env yang dimuat terlambat tetap terbaca).
  return async function model(req: ModelRequest): Promise<ModelReply> {
    const apiKey = opts.apiKey ?? premiumKeysFromEnv(opts.env ?? process.env).anthropic  // kunci API: dari opsi, cadangan dari env (rahasia, tidak dicetak)
    if (!apiKey) throw new AgentModelError('model_unconfigured', 'Kunci model agen belum dipasang.')  // tanpa kunci: lempar galat `model_unconfigured`
    const body = {  // badan permintaan:
      model: AGENT_MODEL,  // model agen
      // Spread `...req.messages` menyalin semua pesan riwayat setelah pesan `system`.
      messages: [{ role: 'system', content: req.system }, ...req.messages],
      // Model Claude menghitung penalaran tersembunyi ke dalam max_tokens; batas kecil membuat jawaban kosong.
      max_tokens: Math.max(req.maxTokens, 1600),
    }  // akhir badan permintaan
    const res = await post(AGENT_MODEL_URL, body, {  // POST ke Anthropic dengan kunci di header Authorization
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },  // header: kunci Bearer dan tipe JSON
      timeout: AGENT_MODEL_TIMEOUT_MS,  // batas waktu 60 detik
    })
    if (res.status < 200 || res.status >= 300) throw new AgentModelError('model_http', `Model agen membalas status ${res.status}.`)  // status bukan 2xx: lempar galat `model_http`
    const text = res.data?.choices?.[0]?.message?.content  // teks balasan dari `choices[0].message.content`
    const usage = usageFrom(res.data)  // jumlah token terpakai (bila ada)
    // `...(usage ? { usage } : {})` = sisipkan properti `usage` hanya bila ada (spread dari objek kosong tidak menambah apa-apa).
    return { text: typeof text === 'string' ? text : '', ...(usage ? { usage } : {}) }
  }  // akhir fungsi model
}
