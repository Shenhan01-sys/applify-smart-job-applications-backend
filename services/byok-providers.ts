/**
 * services/byok-providers.ts: satu-satunya daftar penyedia model AI yang boleh dipakai pengguna dengan kunci API miliknya sendiri (BYOK).
 *
 * PERAN FILE
 * Pengguna bisa membawa kunci API sendiri (Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek, dan lain-lain). Daftar penyedia, alamat endpoint, cara menempelkan kunci, dan awalan kunci ditulis HANYA di sini.
 * `byok-guard.ts` dan `api/routes/llm-keys.ts` menurunkan semuanya dari daftar ini. Alamat dasar (`baseUrl`) dan alamat validasi dikunci di kode (hanya https) dan tidak pernah berasal dari input pengguna:
 * kunci tidak boleh terkirim ke host yang diketik pengguna (atau penyerang yang memegang sesi pengguna). Penyedia berstatus `verified: false` adalah placeholder yang ditolak sampai endpoint-nya diverifikasi.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/llm-keys.ts (prefix /api/llm-keys): mengimpor `getByokProvider` langsung dari file ini; fungsi lain (`isByokProvider`, `isVerifiedProvider`, daftar id) diterima lewat re-ekspor di services/byok-guard.ts.
 * - services/byok-guard.ts: memakai `BYOK_PROVIDER_IDS`, `BYOK_PROVIDER_REGISTRY`, `getByokProvider`, `isByokProvider`, `isVerifiedProvider` untuk memvalidasi kunci ke endpoint penyedia.
 * - Registri yang sama ada di dua sisi lain (frontend `src/lib/llmKeys.ts`, Edge Function `supabase/functions/_shared/byok-providers.ts`); id dan flag `verified` harus sama.
 * - Tidak mengimpor modul proyek lain.
 *
 * ANALOGI LARAVEL
 * Mirip `config/services.php`: satu array konfigurasi yang menjadi sumber kebenaran daftar layanan eksternal, dibaca oleh banyak class.
 *
 * DAFTAR ISI
 * - ByokFormat, ByokHeaderStyle, ByokProviderEntry: tipe.
 * - REGISTRY: data penyedia. ByokProvider: tipe gabungan id.
 * - BYOK_PROVIDER_REGISTRY, BYOK_PROVIDER_IDS: ekspor daftar.
 * - isByokProvider (type guard), getByokProvider, isVerifiedProvider.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa `baseUrl` tidak boleh dari pengguna? Kalau boleh, pengguna jahat (atau penyerang dengan sesi pengguna) bisa mengarahkan kunci ke server miliknya dan mencuri kunci pengguna lain yang tersimpan.
 * 2. Apa arti `verified: false`? Endpoint belum dicek terhadap dokumentasi penyedia; baseUrl kosong dan PUT menolak (400 `provider_unverified`), jadi kunci tidak pernah dikirim ke alamat yang belum diverifikasi.
 * 3. Apa yang dilakukan `as const satisfies`? Lihat catatan di atas akhir array REGISTRY.
 */
/**
 * The one list of providers a user can bring a key for (BYOK). byok-guard.ts and api/routes/llm-keys.ts derive
 * everything from it: ids, labels, which hosts a key may be sent to, how the key is attached, and which key prefixes
 * belong to which provider. No other file may hardcode the provider list.
 *
 * The same registry exists on the other two sides (frontend `src/lib/llmKeys.ts`, edge function
 * `supabase/functions/_shared/byok-providers.ts`). The ids and the `verified` flags must match.
 *
 * Rules:
 *  - `baseUrl` and `validate.url` are fixed here, https only. A base URL is never user input: a key must not be
 *    sendable to a host the user (or an attacker holding the user's session) typed in.
 *  - `baseUrl` is the prefix the model call appends its path to: `/chat/completions` for format 'openai',
 *    `/v1/messages` for format 'anthropic'.
 *  - `verified: false` marks a placeholder. Its endpoints have not been checked against the provider's own
 *    documentation yet, so it has an empty baseUrl and PUT refuses it (400 provider_unverified): no key is ever sent
 *    to an address nobody has verified. Flip the flag only together with real, checked URLs.
 */

// Format panggilan model: 'openai' (`/chat/completions`) atau 'anthropic' (`/v1/messages`).
export type ByokFormat = 'openai' | 'anthropic'

// ByokHeaderStyle: cara menempelkan kunci ke permintaan validasi: 'bearer' (`Authorization: Bearer <kunci>`), 'x-api-key', atau 'x-goog-api-key' (Google).
/**
 * How the key is attached to the validation request:
 *  - 'bearer'         Authorization: Bearer <key>
 *  - 'x-api-key'      x-api-key: <key>
 *  - 'x-goog-api-key' x-goog-api-key: <key>   (Google answers an invalid key with 400, see classifyValidationStatus)
 */
export type ByokHeaderStyle = 'bearer' | 'x-api-key' | 'x-goog-api-key'

// ByokProviderEntry: bentuk satu entri penyedia: `id`, `label` (nama di UI), `format`, `baseUrl` (awalan alamat panggilan model), `validate` (satu GET murah untuk mengecek kunci: 2xx berarti kunci hidup, 401/403 ditolak),
// `keyPrefix` (opsional; kunci berawalan ini milik penyedia ini saja, selainnya `wrong_provider`), `requiresModel` (opsional; pengguna wajib menyebut nama model), `verified`.
export interface ByokProviderEntry {
  id: string  // kode penyedia (kunci unik di database dan UI)
  label: string  // nama tampilan di UI
  /** Wire format of the model call. 'anthropic' also adds the `anthropic-version` header to the validation request. */
  format: ByokFormat
  baseUrl: string  // awalan alamat panggilan model
  /** One cheap GET that answers 2xx for a working key and 401/403 for a refused one. */
  validate: { url: string; headerStyle: ByokHeaderStyle }
  /** A key that starts with this text belongs to this provider only (anything else is `wrong_provider`). */
  keyPrefix?: string
  /** True when the preset has no default model, so the user must name one (400 model_required otherwise). */
  requiresModel?: boolean
  verified: boolean  // true bila endpoint sudah diperiksa ke dokumentasi penyedia
}

// REGISTRY: data seluruh penyedia, satu objek per penyedia. Catatan: Anthropic memakai format 'anthropic'; sebagian besar lain memakai format 'openai' (kompatibel OpenAI). `zhipu` dan `qwen` masih placeholder (tidak ada cara cek kunci yang terdokumentasi): `verified: false`, alamat kosong.
const REGISTRY = [
  {  // entri Anthropic (Claude)
    id: 'anthropic',  // kode penyedia
    label: 'Anthropic (Claude)',  // nama tampilan
    format: 'anthropic',  // format panggilan Anthropic Messages (bukan kompatibel OpenAI)
    baseUrl: 'https://api.anthropic.com',  // alamat dasar API
    validate: { url: 'https://api.anthropic.com/v1/models?limit=1', headerStyle: 'x-api-key' },  // validasi: GET daftar model 1 item, kunci lewat header x-api-key
    keyPrefix: 'sk-ant-',  // kunci Anthropic selalu berawalan ini; awalan lain ditolak sebagai salah penyedia
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri OpenAI
    id: 'openai',  // kode penyedia
    label: 'OpenAI',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://api.openai.com/v1',  // alamat dasar API
    validate: { url: 'https://api.openai.com/v1/models', headerStyle: 'bearer' },  // validasi: GET daftar model dengan Bearer token
    // Applify has not tested any OpenAI model yet, so there is no default.
    requiresModel: true,
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri Google Gemini
    id: 'gemini',  // kode penyedia
    label: 'Google Gemini',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',  // alamat dasar versi kompatibel OpenAI
    validate: { url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', headerStyle: 'x-goog-api-key' },  // validasi: GET daftar model 1 item, kunci lewat header x-goog-api-key
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri OpenRouter
    id: 'openrouter',  // kode penyedia
    label: 'OpenRouter',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://openrouter.ai/api/v1',  // alamat dasar API
    validate: { url: 'https://openrouter.ai/api/v1/key', headerStyle: 'bearer' },  // validasi: GET info kunci dengan Bearer token
    keyPrefix: 'sk-or-',  // kunci OpenRouter berawalan ini
    verified: true,  // endpoint sudah diperiksa
  },
  // Third-party OpenAI-compatible providers (Hans, 23 Nov 2026). Endpoints checked against each provider's own
  // documentation on 2026-11-23 (sources in Applify-Obsidian/NextRoadMap/19). International endpoints only: keys of
  // the mainland-China platforms are separate accounts and are not offered here.
  {
    id: 'deepseek',  // kode penyedia
    label: 'DeepSeek',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://api.deepseek.com',  // alamat dasar API
    validate: { url: 'https://api.deepseek.com/models', headerStyle: 'bearer' },  // validasi: GET daftar model dengan Bearer token
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri Moonshot AI
    id: 'moonshot',  // kode penyedia
    label: 'Moonshot AI (Kimi, platform internasional)',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://api.moonshot.ai/v1',  // alamat dasar platform internasional
    validate: { url: 'https://api.moonshot.ai/v1/models', headerStyle: 'bearer' },  // validasi: GET daftar model dengan Bearer token
    verified: true,  // endpoint sudah diperiksa
  },
  // No documented cheap key check (a GET that needs the key) as of 2026-11-23, so they stay off. Their models can
  // be reached through Numes, CrowLLM or OpenRouter meanwhile.
  { id: 'zhipu', label: 'Zhipu AI (GLM)', format: 'openai', baseUrl: '', validate: { url: '', headerStyle: 'bearer' }, verified: false },
  { id: 'qwen', label: 'Qwen (Alibaba Cloud)', format: 'openai', baseUrl: '', validate: { url: '', headerStyle: 'bearer' }, verified: false },  // Qwen: sama seperti Zhipu, belum ada cek kunci murah, jadi belum terverifikasi dan nonaktif
  {  // entri Xiaomi MiMo
    id: 'mimo',  // kode penyedia
    label: 'Xiaomi MiMo',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://api.xiaomimimo.com/v1',  // alamat dasar API
    validate: { url: 'https://api.xiaomimimo.com/v1/models', headerStyle: 'bearer' },  // validasi: GET daftar model dengan Bearer token
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri Numes
    id: 'numes',  // kode penyedia
    label: 'Numes',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://api.numes.ai/api/v1',  // alamat dasar API
    // Numes documents GET /key as the key check.
    validate: { url: 'https://api.numes.ai/api/v1/key', headerStyle: 'bearer' },
    verified: true,  // endpoint sudah diperiksa
  },
  {  // entri CrowLLM
    id: 'crowllm',  // kode penyedia
    label: 'CrowLLM',  // nama tampilan
    format: 'openai',  // format kompatibel OpenAI
    baseUrl: 'https://crowllm.com/v1',  // alamat dasar API
    // Weak check: /v1/models also answers anonymously. A bogus key sent with it got 401 on 2026-11-23, but that
    // behaviour is not documented. The edge function still marks the key invalid on its first 401.
    validate: { url: 'https://crowllm.com/v1/models', headerStyle: 'bearer' },
    requiresModel: true,  // tanpa model bawaan: pengguna wajib menyebut nama model
    verified: true,  // endpoint sudah diperiksa
  },
// `as const`: array dan semua nilainya read-only dengan tipe literal (mis. id anthropic bertipe literal "anthropic", bukan `string` umum). `satisfies readonly ByokProviderEntry[]` (sintaks TypeScript 4.9): memeriksa setiap entri cocok dengan bentuk `ByokProviderEntry` TANPA melebarkan tipenya,
// sehingga TypeScript masih tahu id-nya persis literal tersebut (dasar untuk tipe `ByokProvider`).
] as const satisfies readonly ByokProviderEntry[]

// ByokProvider: gabungan semua id penyedia ('anthropic' | 'openai' | ...), diturunkan otomatis dari REGISTRY: `(typeof REGISTRY)[number]['id']` = tipe properti `id` pada elemen array.
export type ByokProvider = (typeof REGISTRY)[number]['id']

// Registri dengan tipe pelebaran `readonly ByokProviderEntry[]` supaya pemanggil bisa membaca properti opsional (`keyPrefix`, `requiresModel`) tanpa error tipe.
export const BYOK_PROVIDER_REGISTRY: readonly ByokProviderEntry[] = REGISTRY

// Daftar semua id penyedia (terverifikasi atau tidak) sesuai urutan registri: `REGISTRY.map((entry) => entry.id)`.
/** Every provider id, verified or not, in registry order. */
export const BYOK_PROVIDER_IDS: readonly ByokProvider[] = REGISTRY.map((entry) => entry.id)

// isByokProvider: type guard (`value is ByokProvider`): true bila `value` string dan ada di daftar id. `(BYOK_PROVIDER_IDS as readonly string[]).includes(value)` = cast agar `.includes` menerima string biasa.
export function isByokProvider(value: unknown): value is ByokProvider {
  return typeof value === 'string' && (BYOK_PROVIDER_IDS as readonly string[]).includes(value)  // harus string dan terdaftar di daftar kode
}

// getByokProvider: mengambil entri penyedia menurut id. `find(...)!` (tanda seru = non-null assertion): aman karena `id` bertipe `ByokProvider` yang pasti ada di registri.
export function getByokProvider(id: ByokProvider): ByokProviderEntry {
  return BYOK_PROVIDER_REGISTRY.find((entry) => entry.id === id)!  // cari entri menurut kode; tanda `!` aman karena kode pasti ada di registri
}

// isVerifiedProvider: true bila penyedia boleh dipakai (kunci boleh divalidasi, disimpan, atau dikirim): `verified === true` DAN `baseUrl` dan `validate.url` berawalan `https://`. Pemeriksaan https ganda mencegah entri keliru yang memakai http atau kosong.
// Kalau diubah: melonggarkan `startsWith('https://')` membuka kemungkinan kunci terkirim tanpa enkripsi.
/** True when the provider's endpoints were checked: only then may a key be validated, stored or sent. */
export function isVerifiedProvider(id: ByokProvider): boolean {
  const entry = getByokProvider(id)  // ambil entri penyedia
  return entry.verified === true && entry.baseUrl.startsWith('https://') && entry.validate.url.startsWith('https://')  // terverifikasi, dan kedua alamat wajib HTTPS agar kunci tidak terkirim tanpa enkripsi
}
