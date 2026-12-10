/**
 * services/ai-providers.ts: kamus penyedia model AI "premium" (Numes, Gemini, Anthropic/Claude) dan perakit rantai cadangannya.
 *
 * PERAN FILE
 * Backend memanggil beberapa penyedia model AI dengan urutan cadangan (fallback): bila satu gagal, coba berikutnya. File ini menjawab tiga pertanyaan:
 * (1) penyedia apa yang tersedia dan di URL mana (`ENDPOINTS`), (2) model apa yang dicoba dan urutannya (`premiumChain`, dari env `FREE_MODELS`/`PRO_MODELS`/`CLAUDE_MODELS` atau daftar bawaan),
 * (3) apakah mode "Claude saja" aktif (`claudeOnlyMode`, bawaan AKTIF). File ini hanya merakit DAFTAR tujuan; panggilan HTTP sebenarnya dilakukan pemanggil.
 *
 * POSISI DI ALUR APPLIFY
 * - services/ai-pipeline.service.ts memakai `premiumChainParts`, `premiumKeysFromEnv`, `PREMIUM_CALL_TIMEOUT_MS`, `NUMES_CALL_TIMEOUT_MS` untuk memanggil model; pipeline itu dipakai
 *   api/routes/ai.ts (/api/ai/*) dan api/routes/approval.ts (/api/approvals/*).
 * - services/off-portal-ai.service.ts juga memakainya (rute lowongan di luar portal: api/routes/jobs.ts).
 * - services/agent-model.ts memakai `premiumKeysFromEnv` untuk kunci Anthropic (api/routes/extension-agent.ts).
 * - File ini memanggil services/numes-keys.ts (kolam kunci Numes: `numesPoolFor`, `parseNumesKeys`, `NUMES_CHAT_URL`, `DEFAULT_NUMES_CALL_TIMEOUT_MS`).
 * - Salinan pola yang sama ada di Edge Function frontend (`_shared/providers.ts`) karena backend dan frontend adalah paket terpisah yang tidak saling mengimpor.
 *
 * ANALOGI LARAVEL
 * Mirip `config/services.php` + class yang memilih driver (seperti `Mail::mailer(...)` dengan daftar failover di `config/mail.php`): daftar driver berurutan, tiap driver butuh kunci API dari env, driver tanpa kunci dilewati.
 *
 * DAFTAR ISI
 * - PremiumProvider, ResolvedPremiumModel, PremiumKeys: tipe.
 * - ENDPOINTS, NUMES_MODELS, DEFAULT_FREE_MODELS, DEFAULT_PRO_MODELS: konstanta daftar model.
 * - positiveEnvMs, PREMIUM_CALL_TIMEOUT_MS, NUMES_CALL_TIMEOUT_MS: batas waktu panggilan.
 * - claudeOnlyMode, claudeModelEntries: mode Claude saja.
 * - parseModelList, resolvePremiumModel, premiumKeysFromEnv: pengurai env dan entri.
 * - premiumChainParts, premiumChain: perakit rantai akhir.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Apa yang terjadi bila kunci suatu penyedia tidak ada? `resolvePremiumModel` mengembalikan `null` dan entri itu disaring; rantai tetap jalan dengan penyedia lain.
 * 2. Kenapa Anthropic ditaruh paling belakang pada mode campuran? Komentar kode: pemilik ingin menghemat kredit Anthropic (keputusan 24 Nov 2026). Pada mode Claude saja (bawaan), Anthropic satu-satunya.
 * 3. Apa artinya `:free` pada nama model Numes? Menurut komentar kode: endpoint berharga nol yang tidak pernah ditagih.
 * 4. Kenapa timeout dibaca sekali saat modul dimuat? `PREMIUM_CALL_TIMEOUT_MS` dihitung saat impor dari env; mengubah env sesudah server jalan tidak berpengaruh sampai restart.
 */
// Penyedia model AI tambahan untuk backend: Numes, Gemini, dan Anthropic lewat endpoint kompatibel OpenAI.
// Salinan pola `resolveModel` di applify-smart-job-applications/supabase/functions/_shared/providers.ts
// (backend adalah paket terpisah dan tidak mengimpor kode frontend).
//
// Entri rantai: "numes:<author/slug>", "gemini:<model>", atau "anthropic:<model>". Entri tanpa awalan (slug
// OpenRouter) tidak dipakai di sini karena rantai OpenRouter dan Groq sudah ada di ai-pipeline.service.ts. Entri
// yang kuncinya tidak terpasang dilewati, jadi rantai tetap jalan walau hanya sebagian kunci ada.
//
// Urutan panggilan di ai-pipeline.service.ts: Numes dan Gemini (`first`), lalu rantai OpenRouter, lalu Groq, dan
// Anthropic paling akhir (`last`). Anthropic selalu di belakang apa pun isi FREE_MODELS / PRO_MODELS: pemilik ingin
// menghemat kredit Anthropic, jadi Claude hanya dipakai bila semua penyedia lain gagal (keputusan 24 Nov 2026).

// Dari numes-keys.ts: batas waktu bawaan Numes, URL chat Numes, `numesPoolFor` (membuat kolam kunci berputar dari beberapa kunci), `parseNumesKeys` (membaca kunci dari env), dan tipe `NumesKeyPool`.
import { DEFAULT_NUMES_CALL_TIMEOUT_MS, NUMES_CHAT_URL, numesPoolFor, parseNumesKeys, type NumesKeyPool } from './numes-keys.js'  // impor: waktu bawaan Numes, URL chat, pembuat kolam kunci, pembaca kunci, dan tipe kolam

// Tiga nama penyedia yang didukung (union literal): 'numes', 'gemini', 'anthropic'.
export type PremiumProvider = 'numes' | 'gemini' | 'anthropic'

/**
 * ResolvedPremiumModel: satu entri rantai yang SUDAH diterjemahkan menjadi tujuan panggilan: penyedia, entri asli (untuk log), nama model, URL, header HTTP, dan (khusus Numes) `pool` kolam kunci.
 * Untuk Numes header `Authorization` sengaja kosong karena kunci dipasang per percobaan oleh kolam.
 */
export interface ResolvedPremiumModel {
  provider: PremiumProvider  // penyedia hasil terjemahan
  /** Entri asli di rantai, untuk log. */
  entry: string
  model: string  // nama model yang dikirim ke penyedia
  url: string  // URL endpoint chat penyedia
  /** Untuk Numes tanpa Authorization: kuncinya dipasang per percobaan oleh kolam kunci. */
  headers: Record<string, string>
  /** Hanya Numes: kolam kunci platform (NUMES_API_KEY, _2, _3). */
  pool?: NumesKeyPool
}

// Tabel penyedia -> URL endpoint chat kompatibel OpenAI. `Record<PremiumProvider, string>` memastikan semua penyedia punya URL (TypeScript menolak bila ada yang terlewat).
const ENDPOINTS: Record<PremiumProvider, string> = {
  numes: NUMES_CHAT_URL,  // Numes: URL dari modul numes-keys
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',  // Gemini: endpoint chat kompatibel OpenAI
  anthropic: 'https://api.anthropic.com/v1/chat/completions',  // Anthropic: endpoint chat kompatibel OpenAI
}

// Catatan: id model Numes bawaan (daftar dipisah koma) dipilih pemilik proyek; akhiran `:free` = endpoint gratis yang tidak pernah ditagih. Baris `NUMES_MODELS` di bawah adalah string "entri rantai" berformat `numes:<id model>`.
// Model Numes bawaan. Dokumen Numes (numes.ai/docs/models, dibaca 24 Nov 2026) tidak mendaftar id model selain contoh,
// karena katalognya dinamis (GET /api/v1/models dengan kunci, atau numes.ai/models). Dua id di bawah dipilih Hans
// 23 Nov 2026 untuk preset Numes (Applify-Obsidian/NextRoadMap/19) dan sama dengan Edge Function. Akhiran `:free`
// berarti hanya endpoint berharga nol: tidak pernah ditagih, dan tidak pernah jatuh ke endpoint berbayar. Id tanpa
// `:free` butuh saldo (402 insufficient_credits bila kosong). Paket Pro memakai dua id yang sama karena tidak ada id
// yang lebih kuat yang bisa diverifikasi dari dokumen; setelah mengecek katalog dan saldo, taruh id berbayar di
// PRO_MODELS (misalnya `numes:author/model`).
const NUMES_MODELS = 'numes:z-ai/glm-5.3-flash:free,numes:deepseek/deepseek-v4.1-flash:free'

// DEFAULT_FREE_MODELS / DEFAULT_PRO_MODELS: daftar bawaan (string dipisah koma) bila env `FREE_MODELS` / `PRO_MODELS` kosong. Isinya Numes, lalu Gemini, lalu Anthropic.
// Template literal `${NUMES_MODELS},...` menyisipkan konstanta ke dalam string.
// Kalau diubah: urutan entri = urutan percobaan; menaruh model yang mahal di depan menaikkan biaya, menaruh model yang sering gagal di depan memperlambat jawaban.
/**
 * Rantai bawaan bila FREE_MODELS / PRO_MODELS tidak diisi. Numes dulu, lalu Gemini, lalu Anthropic. Rantai OpenRouter
 * dan Groq (OPENROUTER_FALLBACK_MODELS, GROQ_FALLBACK_MODELS) dijalankan di antara Gemini dan Anthropic.
 * Sama dengan Edge Function dan worker.
 */
export const DEFAULT_FREE_MODELS = `${NUMES_MODELS},gemini:gemini-3.5-flash-lite,anthropic:claude-haiku-5-5`
export const DEFAULT_PRO_MODELS = `${NUMES_MODELS},gemini:gemini-4-hydrogen,gemini:gemini-4-argon,anthropic:claude-sonnet-5-5,anthropic:claude-haiku-5-5`  // daftar bawaan paket pro: model Numes, dua model Gemini, lalu Claude Sonnet dan Haiku

// positiveEnvMs: membaca angka milidetik positif dari env. Parameter: `raw` (teks env atau undefined), `fallback` (nilai bawaan). Langkah: `Number(raw)`; bila angka terbatas (`Number.isFinite`) dan > 0 pakai itu, selain itu `fallback`.
// Dipakai untuk `PREMIUM_CALL_TIMEOUT_MS` dan `NUMES_CALL_TIMEOUT_MS`. Kalau diubah: bila validasi dibuang, env salah ketik (mis. "abc") menghasilkan `NaN` dan panggilan tanpa batas waktu yang jelas.
/** Batas waktu satu panggilan (ms). Gemini 4 pernah menggantung 90 detik, jadi sengaja pendek. */
export const positiveEnvMs = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw)  // ubah teks env menjadi angka
  return Number.isFinite(n) && n > 0 ? n : fallback  // angka terbatas dan lebih dari 0: dipakai; selain itu nilai bawaan
}
// claudeOnlyMode: true bila mode "Claude saja" aktif. Parameter: `env` (bawaan `process.env`). Langkah: baca `AI_PROVIDER_MODE` (bawaan 'claude'), `trim`, huruf kecil, dan bandingkan: HANYA nilai 'mixed' mematikan mode ini (`!== 'mixed'`).
// Dibaca saat dipanggil (bukan saat impor) supaya tes dapat mengubah env. Kalau diubah: mode bawaan menentukan apakah rantai Numes/Gemini/OpenRouter/Groq dipakai.
/**
 * Mode Claude saja (keputusan Hans, 30 November 2026, sesudah semua model gratis gagal dalam satu run: Gemini 503/429,
 * OpenRouter 429, Numes cooldown). AI_PROVIDER_MODE=claude (bawaan) memakai Anthropic saja; AI_PROVIDER_MODE=mixed
 * mengembalikan rantai Numes/Gemini/OpenRouter/Groq dengan Anthropic paling akhir. Dibaca saat dipanggil supaya tes bisa
 * mengubahnya.
 */
export function claudeOnlyMode(env: Record<string, string | undefined> = process.env): boolean {
  return (env.AI_PROVIDER_MODE ?? 'claude').trim().toLowerCase() !== 'mixed'  // aktif kecuali env bernilai persis 'mixed' (bawaan 'claude'); huruf besar kecil tidak dibedakan
}

// claudeModelEntries: urutan model Claude untuk backend. Parameter: `env`. Nilai kembali: daftar entri berformat `anthropic:<model>`.
// Langkah: `parseModelList(env.CLAUDE_MODELS, 'claude-sonnet-5-5,claude-haiku-5-5')` lalu `.map` menambahkan awalan `anthropic:` bila belum ada. Sonnet dulu, Haiku cadangan.
/**
 * Urutan model Claude untuk backend. Sonnet dulu karena backend menulis teks panjang (surat lamaran, CV, jawaban esai);
 * Haiku menjadi cadangan bila Sonnet gagal atau jawabannya ditolak pemeriksaan mutu. CLAUDE_MODELS (dipisah koma, boleh
 * dengan atau tanpa awalan "anthropic:") mengganti urutan. Paket free/pro tidak mengubah urutan.
 */
export function claudeModelEntries(env: Record<string, string | undefined> = process.env): string[] {
  return parseModelList(env.CLAUDE_MODELS, 'claude-sonnet-5-5,claude-haiku-5-5').map((m) =>  // ambil daftar model Claude dari env atau bawaan, lalu beri awalan bila belum ada
    m.startsWith('anthropic:') ? m : `anthropic:${m}`  // sudah berawalan `anthropic:` dibiarkan; selain itu diberi awalan
  )
}

// Batas waktu per panggilan model premium: env `AI_PREMIUM_TIMEOUT_MS`; bila kosong, 60 detik pada mode Claude saja atau 25 detik pada mode campuran (`claudeOnlyMode() ? 60_000 : 25_000`: operator ternary).
// Dihitung sekali saat modul dimuat.
// Mode Claude saja memberi waktu lebih panjang: Sonnet menulis surat lamaran bisa lebih dari 25 detik, dan tidak ada
// Gemini yang bisa menggantung di rantai.
export const PREMIUM_CALL_TIMEOUT_MS = positiveEnvMs(process.env.AI_PREMIUM_TIMEOUT_MS, claudeOnlyMode() ? 60_000 : 25_000)

// NUMES_CALL_TIMEOUT_MS: batas waktu satu percobaan Numes, terpisah dari batas premium, dari env `NUMES_TIMEOUT_MS` atau bawaan numes-keys.ts.
/**
 * Batas waktu satu percobaan Numes (ms), terpisah dari PREMIUM_CALL_TIMEOUT_MS: model gratis Numes yang lambat tidak
 * ditunggu lebih lama dari ini (bawaan 12 detik, env NUMES_TIMEOUT_MS). Seluruh entri Numes dalam satu permintaan juga
 * berbagi NumesBudget (paling banyak 40% sisa waktu atau 15 detik) supaya Gemini tetap kebagian waktu.
 */
export const NUMES_CALL_TIMEOUT_MS = positiveEnvMs(process.env.NUMES_TIMEOUT_MS, DEFAULT_NUMES_CALL_TIMEOUT_MS)

// PremiumKeys: kunci API yang tersedia: `gemini`, `anthropic` (satu string), dan `numes` (satu sampai tiga kunci). `readonly string[]` = array yang tidak boleh diubah.
export interface PremiumKeys {
  gemini?: string  // kunci Gemini
  anthropic?: string  // kunci Anthropic
  /** Kunci platform Numes (satu sampai tiga). */
  numes?: readonly string[]
}

// parseModelList: mengubah teks daftar model dipisah koma menjadi array. Parameter: `raw` (nilai env), `fallback` (daftar bawaan). Langkah: pakai `raw` bila ada isi (bukan spasi saja) selain itu `fallback`; `split(',')`; `trim` tiap entri; `filter(Boolean)` membuang entri kosong.
export function parseModelList(raw: string | undefined, fallback: string): string[] {
  return (raw && raw.trim() ? raw : fallback).split(',').map((m) => m.trim()).filter(Boolean)  // pakai env bila berisi (bukan spasi saja), selain itu bawaan; pisah koma, trim, buang entri kosong
}

// resolvePremiumModel: menerjemahkan satu entri (misalnya `gemini:gemini-3.5-flash-lite`) menjadi `ResolvedPremiumModel`, atau null.
//
// Regex `^(numes|gemini|anthropic):(.+)$`: `^` awal, grup 1 = nama penyedia (salah satu dari tiga), `:` pemisah, grup 2 = nama model (`.+` satu karakter atau lebih), `$` akhir.
// Langkah: bila tidak cocok pola, null. Numes: butuh minimal satu kunci, hasil memakai kolam kunci (header tanpa Authorization). Gemini/Anthropic: butuh kunci masing-masing; header `Authorization: Bearer <kunci>`.
// Kembalian null berarti entri dilewati (tidak ada kunci atau bentuk tidak dikenal). Efek samping: tidak ada.
/** Satu entri menjadi tujuan panggilan, atau null bila bukan entri numes:/gemini:/anthropic: atau kuncinya tidak ada. */
export function resolvePremiumModel(entry: string, keys: PremiumKeys): ResolvedPremiumModel | null {
  const m = /^(numes|gemini|anthropic):(.+)$/.exec(entry)  // pola `penyedia:model` (penyedia hanya numes, gemini, atau anthropic)
  if (!m) return null  // tidak cocok: null
  const provider = m[1] as PremiumProvider  // nama penyedia dari kelompok regex pertama
  // Cabang khusus Numes: kuncinya jamak dan dikelola kolam `numesPoolFor(keys.numes)`, jadi header tidak memuat Authorization.
  if (provider === 'numes') {
    if (!keys.numes || keys.numes.length === 0) return null  // Numes tanpa kunci sama sekali: null (entri dilewati)
    return {  // entri Numes siap dipakai
      provider,  // penyedia
      entry,  // entri asli untuk log
      model: m[2],  // nama model dari kelompok regex kedua
      url: ENDPOINTS.numes,  // URL endpoint Numes
      headers: { 'Content-Type': 'application/json' },  // tanpa Authorization: kunci dipasang per percobaan oleh kolam
      pool: numesPoolFor(keys.numes),  // kolam kunci Numes (kunci diputar saat kena batas)
    }
  }
  // `keys[provider]` = pencarian dinamis: untuk 'gemini' membaca `keys.gemini`, untuk 'anthropic' membaca `keys.anthropic`.
  const key = keys[provider]
  if (!key) return null  // tidak ada kunci untuk penyedia ini: null
  return {  // entri siap dipakai
    provider,  // penyedia
    entry,  // entri asli untuk log
    model: m[2],  // nama model
    url: ENDPOINTS[provider],  // URL endpoint penyedia
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },  // header memuat kunci sebagai Bearer token; header tidak boleh dicatat ke log
  }
}

// premiumKeysFromEnv: membaca kunci dari env: `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, dan kunci Numes lewat `parseNumesKeys`. Nilai kunci tidak pernah ditulis ke log di sini.
export function premiumKeysFromEnv(env: Record<string, string | undefined> = process.env): PremiumKeys {
  return { gemini: env.GEMINI_API_KEY, anthropic: env.ANTHROPIC_API_KEY, numes: parseNumesKeys(env) }  // kunci dari env; nilainya tidak pernah ditulis ke log
}

// premiumChainParts: merakit rantai penyedia untuk satu paket (`tier` 'free' atau 'pro'), dipisah dua bagian: `first` (Numes dan Gemini, urutan dipertahankan) dan `last` (Anthropic).
// Pemanggil (ai-pipeline.service.ts) menjalankan `first`, lalu rantai OpenRouter dan Groq miliknya, lalu `last`.
//
// Langkah: (1) bila mode Claude saja aktif dan ada model Claude yang kuncinya terpasang, kembalikan `{ first: claude, last: [] }` dan selesai; (2) selain itu ambil daftar dari env `PRO_MODELS`/`FREE_MODELS` atau bawaan;
// (3) terjemahkan tiap entri dengan `resolvePremiumModel` dan buang yang null (`filter` dengan type guard `r is ResolvedPremiumModel` agar tipe hasil tidak mengandung null); (4) pisahkan: non-Anthropic ke `first`, Anthropic ke `last`.
// Efek samping: tidak ada. Kalau diubah: memindahkan Anthropic ke `first` membuat Claude dipakai lebih awal (lebih mahal).
/**
 * Rantai Numes/Gemini/Anthropic untuk satu paket, dipisah: `first` (Numes dan Gemini, urutan dipertahankan) jalan
 * sebelum rantai OpenRouter dan Groq, `last` (Anthropic) paling akhir.
 */
export function premiumChainParts(
  tier: 'free' | 'pro',  // paket langganan
  keys: PremiumKeys = premiumKeysFromEnv(),  // kunci penyedia (bawaan dari env)
  env: Record<string, string | undefined> = process.env  // env (disuntikkan agar bisa dites)
): { first: ResolvedPremiumModel[]; last: ResolvedPremiumModel[] } {  // hasil: bagian pertama (Numes, Gemini) dan bagian akhir (Anthropic)
  if (claudeOnlyMode(env)) {  // mode Claude saja
    const claude = claudeModelEntries(env)  // daftar entri Claude
      .map((e) => resolvePremiumModel(e, keys))  // terjemahkan tiap entri
      .filter((r): r is ResolvedPremiumModel => r !== null)  // buang entri yang tidak punya kunci
    if (claude.length > 0) return { first: claude, last: [] }  // ada Claude yang bisa dipakai: hanya itu rantainya
  }
  const list =  // daftar entri sesuai paket
    tier === 'pro'  // paket pro
      ? parseModelList(env.PRO_MODELS, DEFAULT_PRO_MODELS)  // daftar pro dari env atau bawaan
      : parseModelList(env.FREE_MODELS, DEFAULT_FREE_MODELS)  // paket lain: daftar free dari env atau bawaan
  const resolved = list.map((e) => resolvePremiumModel(e, keys)).filter((r): r is ResolvedPremiumModel => r !== null)  // terjemahkan lalu buang yang tidak punya kunci
  return { first: resolved.filter((r) => r.provider !== 'anthropic'), last: resolved.filter((r) => r.provider === 'anthropic') }  // Anthropic selalu dipisah ke bagian akhir
}

// premiumChain: seluruh rantai sebagai satu daftar: `[...first, ...last]` (Anthropic selalu terakhir). Spread `...` menyalin isi array ke array baru.
/** Seluruh rantai Numes/Gemini/Anthropic untuk satu paket: Anthropic selalu paling belakang. */
export function premiumChain(
  tier: 'free' | 'pro',  // paket langganan
  keys: PremiumKeys = premiumKeysFromEnv(),  // kunci penyedia
  env: Record<string, string | undefined> = process.env  // env
): ResolvedPremiumModel[] {  // hasil: satu daftar rantai
  const { first, last } = premiumChainParts(tier, keys, env)  // pecah menjadi dua bagian
  return [...first, ...last]  // gabungkan: Anthropic di belakang
}
