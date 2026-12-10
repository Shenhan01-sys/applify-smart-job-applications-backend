/**
 * numes-keys.ts: pengelola "kolam kunci API" untuk Numes, penyedia model AI utama Applify, lengkap dengan rotasi kunci, pendinginan, dan anggaran waktu.
 *
 * PERAN FILE
 * Applify memanggil model AI lewat beberapa penyedia berurutan (rantai): Numes dulu, lalu Gemini dan lainnya sebagai cadangan. File ini mengatur SATU penyedia itu, yaitu Numes, supaya tahan galat. (1) Membaca beberapa kunci API dari variabel lingkungan (NUMES_API_KEY, NUMES_API_KEY_2 sampai NUMES_API_KEY_5, NUMES_API_KEYS) dan memakainya bergiliran (round-robin). (2) Menentukan apa arti sebuah jawaban galat: kunci yang kena batas laju atau kehabisan kredit "didinginkan" sementara dan kunci berikutnya dicoba; model yang lambat dilepas dan didinginkan tanpa mencoba kunci lain. (3) Membatasi total waktu yang boleh dihabiskan Numes dalam satu permintaan (NumesBudget), supaya penyedia cadangan masih kebagian waktu. Nilai kunci tidak pernah ditulis ke log; log hanya memuat nomor kunci.
 *
 * POSISI DI ALUR APPLIFY (siapa memanggil file ini)
 * - Backend: services/ai-providers.ts (membangun kolam dari env) dan services/ai-pipeline.service.ts (`runWithNumesKeys`, `NumesBudget`, `numesErrorType`).
 * - Worker: worker/src/lib/ai.ts dan worker/src/lib/insight.ts.
 * - Edge Function (Deno, Supabase): supabase/functions/_shared/providers.ts, _shared/chat-chain.ts, dan generate-application/index.ts.
 * - Berkas ini tidak memanggil file lain dan tidak membuat permintaan HTTP sendiri: pemanggil menyerahkan fungsi `attempt` yang mengirim permintaan.
 *
 * SALINAN (TIGA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/numes-keys.ts   (sumber kebenaran)
 *   2. worker/src/lib/numes-keys.ts
 *   3. applify-smart-job-applications/supabase/functions/_shared/numes-keys.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Node di Railway), worker (Playwright, repositori sendiri), dan Edge Function (Deno di server Supabase) adalah tiga paket terpisah yang dideploy sendiri-sendiri dan tidak saling mengimpor. Berkasnya ditulis sebagai TypeScript murni tanpa API Node atau Deno, hanya sintaks yang bisa dihapus tipenya (tanpa `enum` atau parameter properties), supaya jalan di bawah tsx, `node --test`, dan Deno. Tes backend/tests/numes-keys-parity.test.ts membandingkan ketiganya byte demi byte (dilewati bila repositori saudara tidak ada di samping backend); tes perilaku ada di backend/tests/numes-keys.test.ts, worker/tests/numes-keys.test.ts, dan applify-smart-job-applications/tests/numesKeys.test.ts. Ubah di backend lalu salin ke dua tempat lain.
 *
 * ANALOGI LARAVEL
 * Mirip daftar "API key pool" dengan circuit breaker: bila satu key kena rate limit (HTTP 429), Laravel akan mencoba key berikutnya, dan key itu "diistirahatkan" selama beberapa menit sebelum dipakai lagi. Bedanya, di sini semua status disimpan di memori proses (bukan di cache Redis atau MySQL), sehingga hilang saat proses restart dan tidak dibagi antarinstance.
 *
 * DAFTAR ISI
 * - Konstanta URL, batas, dan waktu pendinginan (NUMES_CHAT_URL, MAX_NUMES_KEYS, NUMES_COOLDOWN_RATE_MS, NUMES_COOLDOWN_AUTH_MS, DEFAULT_NUMES_CALL_TIMEOUT_MS, NUMES_MAX_TOTAL_MS, NUMES_BUDGET_SHARE, MIN_NUMES_CALL_MS, NUMES_MODEL_COOLDOWN_MS).
 * - parseNumesKeys: membaca kunci dari env.
 * - NumesKeyPool: kolam kunci (urutan putar, pendinginan kunci dan model).
 * - numesPoolFor, numesPoolFromEnv, resetNumesPools: kolam bersama per daftar kunci.
 * - NumesBudgetOptions, NumesBudget: anggaran waktu satu permintaan.
 * - numesErrorType, NumesReply, NumesVerdict, classifyNumesFailure: membaca dan memutuskan arti jawaban galat.
 * - classifyTransportError: mengelompokkan galat jaringan.
 * - RunNumesOptions, NumesSkipReason, NumesRunResult, runWithNumesKeys: penjalan satu panggilan model dengan semua aturan di atas.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa memakai banyak kunci? Satu kunci punya batas laju dan saldo. Dengan beberapa kunci (paling berguna dari akun Numes berbeda, karena kunci tambahan di akun yang sama tidak menaikkan batas laju akun), kunci yang kena 429 atau 402 didinginkan dan permintaan pindah ke kunci lain tanpa gagal ke pengguna.
 * 2. Kenapa batas waktu atau galat sambungan TIDAK membuat kunci diganti? Itu bukan soal kunci: modelnya yang lambat, kunci lain sama lambatnya. Modelnya dilepas dan didinginkan (NUMES_MODEL_COOLDOWN_MS) supaya permintaan berikutnya melewatinya tanpa menunggu lagi.
 * 3. Untuk apa NumesBudget? Insiden 25 November 2026: dua kunci kali dua model kali 12 sampai 20 detik menghabiskan seluruh anggaran waktu Edge Function (galat 502) sebelum Gemini sempat dipanggil. Sekarang seluruh entri Numes dalam satu permintaan hanya boleh memakai 40 persen anggaran total (paling banyak 15 detik).
 * 4. Kenapa keputusan memakai status HTTP dan `error_type`, bukan teks pesan? Teks pesan bisa berubah dan berbahasa bebas; status dan `error_type` adalah kontrak yang stabil menurut dokumentasi galat Numes.
 * 5. Apa yang terjadi bila semua kunci sedang didinginkan? `plan()` mengembalikan daftar kosong, `runWithNumesKeys` mengembalikan `skipped: 'no_key'`, dan pemanggil pindah ke penyedia berikutnya di rantai.
 */

// Kolam kunci platform untuk Numes (https://api.numes.ai/api/v1), penyedia model utama Applify.
//
// Salinan identik ada di worker/src/lib/numes-keys.ts dan applify-smart-job-applications/supabase/functions/
// _shared/numes-keys.ts (tiga paket terpisah, tidak saling mengimpor). Ubah ketiganya bersama. TypeScript murni
// tanpa API Node atau Deno, hanya sintaks yang bisa dihapus (tanpa enum atau parameter properties), supaya
// jalan di bawah tsx, node --test, dan Deno.
//
// Kunci dibaca dari NUMES_API_KEY, NUMES_API_KEY_2 sampai NUMES_API_KEY_5, lalu NUMES_API_KEYS (dipisah koma). Duplikat dan
// nilai kosong dibuang, paling banyak MAX_NUMES_KEYS kunci. Satu panggilan model memakai kunci berurutan mulai dari
// indeks yang berputar (round-robin) supaya pemakaian tersebar. Hanya status yang khas untuk kunci (401/402/403
// kredit atau izin, 429 laju) yang membuat model yang sama dicoba lagi dengan kunci berikutnya; kunci yang ditolak
// karena kuota atau laju didinginkan sebentar di memori dan dilewati.
//
// Batas waktu dan galat sambungan BUKAN soal kunci: modelnya yang lambat, kunci lain sama lambatnya. Model itu
// langsung dilepas (tanpa mencoba kunci berikutnya) dan, bila karena batas waktu, didinginkan NUMES_MODEL_COOLDOWN_MS
// di memori supaya permintaan berikutnya melewatinya tanpa menunggu lagi. Insiden 25 Nov 2026: dua kunci kali dua
// model kali 12 sampai 20 detik menghabiskan seluruh anggaran waktu Edge Function (galat 502) sebelum Gemini sempat
// dipanggil. Karena itu juga ada NumesBudget: seluruh entri Numes dalam satu permintaan hanya boleh memakai
// NUMES_BUDGET_SHARE dari anggaran total (paling banyak NUMES_MAX_TOTAL_MS), sisanya dipastikan untuk penyedia lain.
//
// Sumber galat: https://numes.ai/docs/api-reference/errors dan /docs/api-reference/limits (dibaca 24 Nov 2026).
// Bentuk galat: {"error":{"code":402,"message":"...","metadata":{"error_type":"insufficient_credits"}}}. Keputusan
// diambil dari status HTTP dan error_type, tidak pernah dari teks pesan. Catatan dokumen: kunci tambahan tidak
// menaikkan batas laju tingkat akun ("Creating additional keys doesn't raise account-level limits"), jadi kunci
// cadangan paling berguna bila berasal dari akun Numes yang berbeda.
//
// Nilai kunci tidak pernah ditulis ke log. Log hanya memuat nomor kunci (1..N).

// NUMES_CHAT_URL: alamat endpoint chat Numes (format kompatibel OpenAI: /chat/completions). Dipakai pemanggil sebagai tujuan permintaan HTTP; berkas ini sendiri tidak membuat permintaan.
export const NUMES_CHAT_URL = 'https://api.numes.ai/api/v1/chat/completions'
/** Paling banyak kunci yang dipakai, supaya satu model yang rusak tidak menghabiskan banyak panggilan. */
// Kalau diubah: angka lebih besar berarti satu model yang rusak bisa menghabiskan lebih banyak percobaan sebelum rantai pindah. Env NUMES_API_KEY_6 dan seterusnya tidak dibaca di mana pun; batas 5 juga sesuai jumlah variabel yang dibaca `parseNumesKeys`.
export const MAX_NUMES_KEYS = 5
/** Pendinginan kunci yang kena 429 tanpa Retry-After, atau 402 (saldo atau batas belanja). */
// Kalau diubah: 60.000 ms = 1 menit. Angka `60_000` memakai pemisah digit (numeric separator) agar mudah dibaca; nilainya tetap 60000.
export const NUMES_COOLDOWN_RATE_MS = 60_000
/** Pendinginan kunci yang ditolak (401, atau 403 yang bukan blokir isi). Kunci dicabut tidak pulih sendiri. */
// Kalau diubah: 10 * 60_000 = 10 menit. Kunci yang dicabut tidak pulih sendiri, jadi didinginkan lebih lama daripada kunci yang kena batas laju.
export const NUMES_COOLDOWN_AUTH_MS = 10 * 60_000
// Dua batas untuk pendinginan yang diturunkan dari header Retry-After pada status 429: paling cepat 1 detik dan paling lama 5 menit, supaya nilai aneh dari server tidak membuat kunci dilewati terlalu singkat atau terlalu lama.
const COOLDOWN_MIN_MS = 1_000
// Batas atas pendinginan hasil Retry-After: 5 menit; header yang meminta menunggu lebih lama tetap dijepit ke angka ini.
const COOLDOWN_MAX_MS = 5 * 60_000
/** Batas waktu satu percobaan Numes (model gratis yang menjawab lambat tidak ditunggu lebih lama). Env NUMES_TIMEOUT_MS menimpanya. */
// Kalau diubah: batas 12 detik per percobaan. Terlalu kecil membuat model gratis yang sedikit lambat selalu dianggap gagal; terlalu besar menghabiskan anggaran waktu permintaan. Env NUMES_TIMEOUT_MS menimpanya (dibaca oleh pemanggil, bukan di berkas ini).
export const DEFAULT_NUMES_CALL_TIMEOUT_MS = 12_000
/** Seluruh entri Numes dalam satu permintaan memakai paling banyak ini (ms), apa pun anggaran totalnya. */
// Kalau diubah: batas tetap 15 detik untuk seluruh entri Numes dalam satu permintaan, apa pun anggaran totalnya. Dipakai `NumesBudget` sebagai batas atas.
export const NUMES_MAX_TOTAL_MS = 15_000
/** Bagian anggaran total satu permintaan yang boleh dipakai seluruh entri Numes. Sisanya untuk Gemini dan penyedia lain. */
// Kalau diubah: 0,4 = 40 persen. Misalnya anggaran total 30 detik: Numes boleh 12 detik (30 x 0,4), sisa 18 detik untuk Gemini dan penyedia lain. Menaikkannya mengurangi waktu penyedia cadangan.
export const NUMES_BUDGET_SHARE = 0.4
/** Sisa anggaran Numes di bawah ini (atau di bawah batas per percobaan bila lebih kecil) tidak cukup untuk satu panggilan. */
// Kalau diubah: bila sisa anggaran Numes lebih kecil dari ini (atau lebih kecil dari batas per percobaan bila itu lebih kecil), percobaan baru dianggap tidak cukup waktu dan dilewati.
export const MIN_NUMES_CALL_MS = 4_000
/** Model yang kena batas waktu dilewati selama ini (ms) di instance yang sama. */
// Kalau diubah: 5 * 60_000 = 5 menit model yang kena batas waktu atau 408 dilewati. Disimpan di memori instance yang sama (tidak dibagi antar instance atau antar restart).
export const NUMES_MODEL_COOLDOWN_MS = 5 * 60_000

// Env: bentuk "kamus variabel lingkungan": kunci string, nilai string atau undefined. Sengaja tidak memakai `process.env` langsung supaya berkas jalan di Deno juga; pemanggil mengirim objek env-nya (di Deno dari `Deno.env`, di Node dari `process.env`).
type Env = Record<string, string | undefined>

/**
 * parseNumesKeys: membaca daftar kunci Numes dari variabel lingkungan.
 *
 * Parameter: `env` kamus variabel lingkungan.
 * Nilai kembali: larik string kunci, urut: NUMES_API_KEY, NUMES_API_KEY_2 sampai NUMES_API_KEY_5, lalu isi NUMES_API_KEYS (dipisah koma). Tanpa duplikat, tanpa nilai kosong, paling banyak MAX_NUMES_KEYS.
 *
 * Langkah kerja:
 *   1. Kumpulkan lima variabel bernomor ke larik `raw`.
 *   2. Bila NUMES_API_KEYS ada, pecah per koma dan tambahkan (`push(...)` dengan spread memasukkan elemen satu per satu).
 *   3. Untuk tiap nilai: `(value ?? '').trim()`; lewati yang kosong atau sudah ada (`includes`); berhenti bila sudah MAX_NUMES_KEYS.
 *
 * Efek samping: tidak ada; nilai kunci tidak ditulis ke log.
 *
 * Kalau diubah: menghapus pemeriksaan duplikat membuat kunci yang sama terdaftar dua kali dan "dua kunci" sebenarnya satu (pendinginan dan rotasi jadi tidak berguna).
 */
/** Kunci platform dari env, urutan: NUMES_API_KEY, _2 sampai _5, lalu NUMES_API_KEYS. Tanpa duplikat, tanpa kosong. */
export function parseNumesKeys(env: Env): string[] {
  // Kandidat kunci mentah dari env. Tipe `string | undefined` karena variabel env yang tidak diisi bernilai undefined.
  const raw: Array<string | undefined> = [
    // Lima slot kunci bernomor: NUMES_API_KEY, lalu NUMES_API_KEY_2 sampai NUMES_API_KEY_5. Hanya nama variabelnya yang tampak di sini, nilai kunci tidak pernah ditulis.
    env.NUMES_API_KEY, env.NUMES_API_KEY_2, env.NUMES_API_KEY_3, env.NUMES_API_KEY_4, env.NUMES_API_KEY_5,
  ]
  // Bila ada env daftar `NUMES_API_KEYS` (kunci dipisah koma), pecah dengan `split(',')` lalu tambahkan semuanya ke kandidat (`...` = spread, meletakkan tiap elemen satu per satu).
  if (env.NUMES_API_KEYS) raw.push(...env.NUMES_API_KEYS.split(','))
  // Hasil bersih, awalnya kosong.
  const out: string[] = []
  // Telusuri kandidat sesuai urutan (slot bernomor dulu, baru daftar koma).
  for (const value of raw) {
    // Kunci dipangkas dari spasi tepi; nilai kosong atau undefined menjadi string kosong.
    const key = (value ?? '').trim()
    // Masukkan hanya bila tidak kosong dan belum ada di hasil (membuang duplikat).
    if (key && !out.includes(key)) out.push(key)
    // Berhenti begitu sudah `MAX_NUMES_KEYS` (5) kunci terkumpul.
    if (out.length >= MAX_NUMES_KEYS) break
  }
  // Kembalikan daftar kunci unik yang sudah dipangkas, paling banyak 5.
  return out
}

/**
 * NumesKeyPool: kolam kunci dengan urutan putar (round-robin) dan pendinginan.
 *
 * Tugasnya mengingat dua hal di memori: kunci mana yang sedang "didinginkan" (dilewati sampai waktu tertentu), dan model mana yang sedang didinginkan karena lambat. Jam bisa disuntik lewat `clock` (bawaan `Date.now`) agar tes bisa memajukan waktu tanpa menunggu sungguhan.
 *
 * Kalau diubah: kelas ini tidak menyentuh jaringan; yang diubah di sini memengaruhi urutan dan lama jeda kunci, bukan isi permintaan.
 */
export class NumesKeyPool {
  // `readonly` = tidak bisa diisi ulang setelah dibuat; `readonly string[]` = larik yang tidak boleh diubah isinya lewat tipe ini.
  readonly keys: readonly string[]
  // Field `private`: hanya bisa diakses dari dalam kelas. `cursor` = indeks kunci yang dicoba lebih dulu pada panggilan berikutnya (penyebab putaran bergilir).
  private cursor = 0
  // `coolUntil[i]` = waktu (ms sejak epoch) sampai kapan kunci ke-i didinginkan; 0 berarti siap.
  private coolUntil: number[]
  // Peta label model (mis. "numes:model:free") ke waktu sampai kapan model itu didinginkan karena lambat.
  private modelCoolUntil: Map<string, number>
  // `clock` = fungsi yang mengembalikan waktu sekarang (ms). Bertipe fungsi tanpa argumen.
  private clock: () => number

  /**
   * Konstruktor: menerima daftar kunci dan jam (bawaan `() => Date.now()`), lalu menyiapkan semua kunci dalam keadaan siap (`coolUntil` berisi nol sebanyak kunci) dan peta pendinginan model kosong.
   */
  constructor(keys: readonly string[], clock: () => number = () => Date.now()) {
    // Simpan daftar kunci di objek ini (tidak bisa diganti karena `readonly`).
    this.keys = keys
    // Simpan fungsi jam (bawaan `Date.now()`, bisa disuntik oleh tes).
    this.clock = clock
    // Siapkan satu slot pendinginan per kunci, semuanya 0 (artinya siap pakai).
    this.coolUntil = keys.map(() => 0)
    // Peta pendinginan model dimulai kosong.
    this.modelCoolUntil = new Map()
  }

  /**
   * size: jumlah kunci di kolam. Dipakai pemanggil dan log ("key 1/2"). `get` membuat ini dibaca seperti properti (`pool.size`), bukan dipanggil seperti fungsi, mirip accessor/atribut model Eloquent.
   */
  get size(): number {
    // Jumlah kunci di kolam.
    return this.keys.length
  }

  /**
   * isCooling: apakah kunci ke-`index` sedang didinginkan, yaitu waktu selesai pendinginannya masih di masa depan (`coolUntil[index] > clock()`).
   */
  isCooling(index: number): boolean {
    // Kunci `index` sedang dingin bila waktu selesai dinginnya masih di masa depan (lebih besar dari jam sekarang).
    return this.coolUntil[index] > this.clock()
  }

  /**
   * coolingLeftMs: sisa pendinginan kunci ke-`index` dalam ms; 0 bila siap. `Math.max(0, ...)` mencegah angka negatif.
   */
  /** Sisa pendinginan (ms), 0 bila kunci siap. */
  coolingLeftMs(index: number): number {
    // Sisa pendinginan = waktu selesai - sekarang, tidak pernah negatif (`Math.max(0, ...)`).
    return Math.max(0, this.coolUntil[index] - this.clock())
  }

  /**
   * cool: mendinginkan kunci ke-`index` selama `ms` milidetik.
   *
   * Hanya berlaku bila `ms > 0` dan indeks sah. Memakai `Math.max(waktuLama, sekarang + ms)`: pendinginan tidak pernah dipersingkat oleh panggilan yang lebih pendek; hanya diperpanjang.
   *
   * Kalau diubah: bila `Math.max` diganti penugasan langsung, kunci yang sudah didinginkan 10 menit bisa "disembuhkan" lebih cepat oleh pendinginan 1 menit dari kegagalan lain.
   */
  cool(index: number, ms: number): void {
    // Hanya bila `ms` positif dan indeks sah: set waktu selesai dingin ke yang lebih lama antara nilai lama dan (sekarang + ms), jadi pendinginan tidak pernah dipendekkan oleh panggilan berikutnya.
    if (ms > 0 && index >= 0 && index < this.keys.length) this.coolUntil[index] = Math.max(this.coolUntil[index], this.clock() + ms)
  }

  /**
   * modelCoolingLeftMs: sisa pendinginan model berlabel `label` dalam ms; 0 bila siap. `?? 0` memberi nilai cadangan bila model belum pernah didinginkan. Model didinginkan karena lambat, bukan karena kuncinya bermasalah.
   */
  /** Sisa pendinginan model (ms), 0 bila model siap. Model didinginkan karena lambat, bukan karena kuncinya. */
  modelCoolingLeftMs(label: string): number {
    // Sisa pendinginan model (ms); `?? 0` bila label belum pernah didinginkan; hasilnya tidak negatif.
    return Math.max(0, (this.modelCoolUntil.get(label) ?? 0) - this.clock())
  }

  /**
   * coolModel: mendinginkan model berlabel `label` selama `ms` milidetik (hanya bila `ms > 0`). Seperti `cool`, hanya memperpanjang, tidak pernah memperpendek.
   */
  coolModel(label: string, ms: number): void {
    // Bila `ms` positif, catat waktu selesai dingin model di peta, mengambil nilai terpanjang antara yang lama dan (sekarang + ms).
    if (ms > 0) this.modelCoolUntil.set(label, Math.max(this.modelCoolUntil.get(label) ?? 0, this.clock() + ms))
  }

  /**
   * plan: menentukan urutan kunci untuk SATU panggilan model.
   *
   * Nilai kembali: larik indeks kunci. Mulai dari `cursor`, memutar melingkar (`% n` = sisa bagi, sehingga sesudah indeks terakhir kembali ke 0), dan melewati kunci yang sedang didinginkan. Kosong bila tidak ada kunci atau semuanya sedang didinginkan.
   *
   * Efek samping: menggeser `cursor` ke satu sesudah kunci pertama yang terpilih, sehingga panggilan berikutnya mulai dari kunci berbeda dan pemakaian tersebar.
   *
   * Kalau diubah: tanpa penggeseran `cursor`, kunci pertama selalu dipakai lebih dulu dan kunci lain hanya menjadi cadangan (beban tidak merata, kunci pertama lebih cepat kena batas laju).
   */
  /**
   * Urutan kunci untuk satu panggilan model: mulai dari indeks yang berputar, kunci yang sedang didinginkan
   * dilewati. Kosong bila tidak ada kunci atau semuanya sedang didinginkan.
   */
  plan(): number[] {
    // Jumlah kunci.
    const n = this.keys.length
    // Urutan indeks kunci yang akan dicoba.
    const order: number[] = []
    // Telusuri semua kunci mulai dari posisi kursor.
    for (let i = 0; i < n; i++) {
      // Indeks kunci ke-i dari kursor, melingkar (`% n`) agar setelah kunci terakhir kembali ke yang pertama.
      const index = (this.cursor + i) % n
      // Hanya kunci yang tidak sedang dingin yang masuk urutan.
      if (!this.isCooling(index)) order.push(index)
    }
    // Geser kursor ke kunci sesudah yang dicoba pertama, supaya panggilan berikutnya mulai dari kunci lain (bergilir, round-robin).
    if (order.length > 0) this.cursor = (order[0] + 1) % n
    // Kembalikan urutan kunci siap pakai (bisa kosong bila semua dingin).
    return order
  }
}

// `pools` adalah penyimpanan tingkat modul: satu kolam per daftar kunci yang unik. Hidup selama proses (atau instance Edge Function) hidup.
const pools = new Map<string, NumesKeyPool>()

/**
 * numesPoolFor: mengambil (atau membuat) kolam bersama untuk daftar kunci tertentu.
 *
 * Kolam disimpan di `pools` dengan kunci pencarian berupa daftar kunci digabung dengan karakter NUL ('\u0000', yang tidak mungkin ada di dalam kunci). Dengan begitu panggilan-panggilan berbeda dengan daftar kunci yang sama memakai kolam yang sama, sehingga putaran dan pendinginan bertahan antarpanggilan.
 *
 * Kalau diubah: bila kolam dibuat baru di tiap panggilan, pendinginan hilang setiap kali dan kunci yang kena batas laju langsung dicoba lagi.
 */
/** Kolam bersama untuk daftar kunci yang sama, supaya putaran dan pendinginan bertahan antarpanggilan. */
export function numesPoolFor(keys: readonly string[]): NumesKeyPool {
  // Identitas kolam = semua kunci digabung dengan karakter NUL (`\u0000`) yang tidak mungkin ada di kunci; kolam sama untuk daftar kunci sama.
  const id = keys.join('\u0000')
  // Cari kolam yang sudah ada untuk identitas itu.
  let pool = pools.get(id)
  // Belum ada:
  if (!pool) {
    // buat kolam baru dari daftar kunci,
    pool = new NumesKeyPool(keys)
    // dan simpan di peta modul agar pemanggil berikutnya memakai kolam (dan pendinginan) yang sama.
    pools.set(id, pool)
  }
  // Kembalikan kolam (baru atau lama).
  return pool
}

/**
 * numesPoolFromEnv: jalan pintas: `parseNumesKeys(env)` lalu `numesPoolFor(...)`.
 */
export function numesPoolFromEnv(env: Env): NumesKeyPool {
  // Kolam dari env: baca kunci lewat `parseNumesKeys`, lalu cari atau buat kolamnya lewat `numesPoolFor`.
  return numesPoolFor(parseNumesKeys(env))
}

/**
 * resetNumesPools: mengosongkan semua kolam bersama. Hanya untuk tes, supaya satu tes tidak mewarisi pendinginan dari tes lain.
 */
/** Hanya untuk tes: lupakan semua kolam bersama (termasuk pendinginan kunci dan model). */
export function resetNumesPools(): void {
  // Kosongkan peta kolam; dipakai tes agar pendinginan satu tes tidak bocor ke tes lain.
  pools.clear()
}

/**
 * NumesBudgetOptions: pilihan untuk membuat NumesBudget. Semua opsional (`?`); `clock` dipakai tes.
 */
export interface NumesBudgetOptions {
  /** Anggaran total waktu permintaan (ms). Entri Numes boleh memakai `share` darinya. Kosong = hanya batas tetap. */
  totalBudgetMs?: number
  /** Bagian dari anggaran total. Bawaan NUMES_BUDGET_SHARE. */
  share?: number
  /** Batas tetap total waktu semua entri Numes (ms). Bawaan NUMES_MAX_TOTAL_MS. */
  maxTotalMs?: number
  // Jam kustom (fungsi yang mengembalikan ms); bawaan `Date.now()`. Tanda `?` = opsional.
  clock?: () => number
}

/**
 * NumesBudget: pencatat anggaran waktu bersama untuk semua entri Numes dalam SATU permintaan.
 *
 * Cara pakai: dibuat satu per permintaan lalu diberikan ke setiap `runWithNumesKeys`. Batasnya `limitMs` = min(batas tetap, bagian x anggaran total). Setiap percobaan menambah `spend(lama)`. Bila sisa tidak cukup, percobaan berikutnya dilewati dan rantai langsung pindah ke penyedia berikutnya, jadi Numes yang lambat tidak menghabiskan waktu yang dicadangkan untuk Gemini.
 *
 * Kalau diubah: batas-batas bawaan (15 detik, 40 persen, minimal 4 detik per percobaan) adalah jawaban untuk insiden 25 November 2026; mengubahnya mengembalikan risiko galat 502 di Edge Function.
 */
/**
 * Anggaran waktu bersama semua entri Numes dalam SATU permintaan: buat satu per permintaan dan berikan ke setiap
 * runWithNumesKeys / postChat. Batasnya min(batas tetap, share * anggaran total); waktu tiap percobaan dijumlahkan.
 * Bila sudah terlampaui, entri Numes sisanya dilewati dan rantai langsung ke penyedia berikutnya, jadi Numes yang
 * lambat tidak pernah menghabiskan anggaran yang dicadangkan untuk Gemini.
 */
export class NumesBudget {
  /** Batas total waktu Numes (ms) untuk permintaan ini. */
  readonly limitMs: number
  // `spent` = total ms yang sudah dihabiskan percobaan Numes dalam permintaan ini.
  private spent = 0
  // Jam anggaran; bisa disuntik lewat opsi `clock` agar tes tidak perlu menunggu waktu sungguhan.
  private clock: () => number

  /**
   * Konstruktor: menghitung `limitMs`.
   *
   *   1. `maxTotal`: `opts.maxTotalMs` bila diberikan dan >= 0, jika tidak NUMES_MAX_TOTAL_MS.
   *   2. `share`: `opts.share` bila diberikan dan >= 0, jika tidak NUMES_BUDGET_SHARE.
   *   3. Bila `totalBudgetMs` ada dan terhingga: `limitMs = min(maxTotal, max(0, floor(total x share)))`; jika tidak: `limitMs = maxTotal`.
   *   4. `clock` = opsi `clock`, atau `Date.now`. Operator `??` memakai nilai kanan hanya bila kiri null/undefined.
   */
  constructor(opts: NumesBudgetOptions = {}) {
    // Batas tetap: dari opsi bila diberikan dan tidak negatif, kalau tidak `NUMES_MAX_TOTAL_MS` (15 detik).
    const maxTotal = opts.maxTotalMs !== undefined && opts.maxTotalMs >= 0 ? opts.maxTotalMs : NUMES_MAX_TOTAL_MS
    // Anggaran total permintaan dari pemanggil (ms), bisa undefined.
    const total = opts.totalBudgetMs
    // Bagian anggaran untuk Numes: dari opsi bila sah, kalau tidak `NUMES_BUDGET_SHARE` (0,4 = 40 persen).
    const share = opts.share !== undefined && opts.share >= 0 ? opts.share : NUMES_BUDGET_SHARE
    // Batas Numes: bila anggaran total berupa angka terhingga, ambil yang lebih kecil antara batas tetap dan (total x bagian, dibulatkan ke bawah, minimal 0); kalau tidak ada anggaran total, pakai batas tetap.
    this.limitMs = total !== undefined && Number.isFinite(total) ? Math.min(maxTotal, Math.max(0, Math.floor(total * share))) : maxTotal
    // Simpan jam (opsi `clock` bila ada, kalau tidak `Date.now()`).
    this.clock = opts.clock ?? (() => Date.now())
  }

  /**
   * now: waktu sekarang menurut jam anggaran (ms). Dipakai pemanggil untuk mengukur lama satu percobaan.
   */
  now(): number {
    // Waktu sekarang dari jam anggaran (ms).
    return this.clock()
  }

  /**
   * spentMs: total ms yang sudah dihabiskan (hanya baca).
   */
  get spentMs(): number {
    // Total ms yang sudah dihabiskan percobaan sejauh ini.
    return this.spent
  }

  /**
   * remainingMs: sisa anggaran = `limitMs - spent`, tidak pernah negatif.
   */
  get remainingMs(): number {
    // Sisa anggaran = batas - terpakai, tidak pernah negatif.
    return Math.max(0, this.limitMs - this.spent)
  }

  /**
   * spend: menambah waktu yang sudah dihabiskan sebesar `ms` (diabaikan bila `ms <= 0`).
   */
  spend(ms: number): void {
    // Tambahkan lama percobaan ke total terpakai, hanya bila positif.
    if (ms > 0) this.spent += ms
  }

  /**
   * callTimeoutMs: menentukan batas waktu percobaan berikutnya.
   *
   * Parameter: `perCallMs` batas per percobaan yang diinginkan.
   * Nilai kembali: min(perCallMs, sisa anggaran), atau 0 bila percobaan tidak boleh dilakukan: `perCallMs` bukan angka positif, atau sisa anggaran lebih kecil dari min(MIN_NUMES_CALL_MS, perCallMs). Nilai 0 berarti "lewati".
   *
   * Kalau diubah: `!(perCallMs > 0)` (bukan `perCallMs <= 0`) sengaja, supaya NaN juga dianggap tidak sah.
   */
  /** Batas waktu percobaan berikutnya: `perCallMs` dipangkas ke sisa anggaran. 0 = sisa terlalu sedikit, lewati. */
  callTimeoutMs(perCallMs: number): number {
    // Sisa anggaran Numes saat ini.
    const left = this.remainingMs
    // Tolak (kembalikan 0) bila batas per percobaan tidak positif, atau sisa anggaran lebih kecil dari yang diperlukan agar percobaan bermakna (batas minimum `MIN_NUMES_CALL_MS`, 4 detik, atau batas per percobaan bila lebih kecil). 0 berarti jangan mencoba.
    if (!(perCallMs > 0) || left < Math.min(MIN_NUMES_CALL_MS, perCallMs)) return 0
    // Selain itu pakai yang lebih kecil antara batas per percobaan dan sisa anggaran.
    return Math.min(perCallMs, left)
  }
}

/**
 * numesErrorType: mengambil `error.metadata.error_type` dari badan jawaban galat Numes, atau null.
 *
 * Bentuk badan galat: {"error":{"code":402,"message":"...","metadata":{"error_type":"insufficient_credits"}}}. Parameter `body` bertipe `unknown` lalu di-cast (type assertion) ke bentuk yang diharapkan; rantai `?.` (optional chaining) berhenti dengan aman bila ada bagian yang tidak ada. Hanya nilai string yang dikembalikan.
 */
/** error.metadata.error_type dari badan galat Numes, atau null. */
export function numesErrorType(body: unknown): string | null {
  // Gali `body.error.metadata.error_type` dengan optional chaining `?.` (aman bila ada bagian yang hilang; tipenya ditegaskan dengan `as` karena `body` bertipe `unknown`).
  const type = (body as { error?: { metadata?: { error_type?: unknown } } } | null | undefined)?.error?.metadata?.error_type
  // Kembalikan hanya bila berupa string, kalau tidak null.
  return typeof type === 'string' ? type : null
}

/**
 * NumesReply: bentuk minimal jawaban yang dipahami berkas ini. `status` = kode HTTP; `retryAfter` = isi header Retry-After (detik atau tanggal HTTP) bila ada; `errorType` = hasil `numesErrorType`. Pemanggil mengisinya dari respons HTTP-nya sendiri.
 */
export interface NumesReply {
  // Kode status HTTP jawaban (200, 429, dan sebagainya).
  status: number
  /** Header Retry-After (detik atau tanggal HTTP), bila ada. */
  retryAfter?: string | number | null
  /** error.metadata.error_type bila badan galatnya terbaca. */
  errorType?: string | null
}

/**
 * NumesVerdict: putusan atas satu jawaban galat.
 *
 *   - rotate: true = coba kunci berikutnya untuk model yang sama (hanya untuk status yang khas untuk kunci).
 *   - coolMs: lama kunci ini dilewati (ms); 0 = tidak didinginkan.
 *   - slow: true = server menjawab bahwa modelnya lambat (408): model dilepas dan didinginkan, kunci lain tidak dicoba.
 */
export interface NumesVerdict {
  /** true = coba kunci berikutnya untuk model yang sama (hanya untuk status yang khas untuk kunci). */
  rotate: boolean
  /** Lama kunci ini dilewati (ms), 0 = tidak didinginkan. */
  coolMs: number
  /** true = server menjawab bahwa modelnya lambat (408): model dilepas dan didinginkan, kunci lain tidak dicoba. */
  slow: boolean
}

/**
 * retryAfterMs: mengubah header Retry-After menjadi milidetik.
 *
 * Retry-After bisa berupa angka detik ("30") atau tanggal HTTP. Angka: dikali 1000. Tanggal: selisih dari sekarang (`Date.parse`), minimal 0. Tidak ada atau tidak terbaca: `null`.
 */
function retryAfterMs(value: NumesReply['retryAfter']): number | null {
  // Header kosong atau tidak ada: tidak ada petunjuk, kembalikan null.
  if (value === undefined || value === null || value === '') return null
  // Coba baca sebagai angka detik.
  const seconds = Number(value)
  // Angka tak negatif: Retry-After dalam detik, ubah ke milidetik (x 1000).
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  // Bukan angka: coba baca sebagai tanggal HTTP (`Date.parse` mengembalikan ms sejak epoch, atau NaN).
  const date = Date.parse(String(value))
  // Bila tanggal sah, sisa waktu = tanggal - sekarang (tidak negatif); kalau tidak, null.
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

/**
 * classifyNumesFailure: memutuskan arti satu jawaban non-2xx dari Numes.
 *
 * Parameter: `reply` (status, retryAfter, errorType).
 * Nilai kembali: NumesVerdict.
 *
 * Tabel keputusan:
 *   - 401 (kunci ditolak): ganti kunci, dinginkan 10 menit.
 *   - 402 (kredit atau batas belanja habis): ganti kunci, dinginkan 1 menit.
 *   - 403: bila `error_type` input_blocked (kebijakan isi) atau cors_forbidden, itu tidak bergantung kunci: jangan ganti kunci. Selain itu ganti kunci, dinginkan 10 menit.
 *   - 429 (batas laju): ganti kunci; dinginkan sesuai Retry-After yang dijepit antara 1 detik dan 5 menit, atau 1 menit bila tidak ada header.
 *   - 408 (server menyerah menunggu model): model lambat (`slow`), kunci lain sama saja; kecuali `error_type` 'cancelled', yang bukan karena lambat.
 *   - lainnya (5xx, 400, 404, 413, 415, 422): masalah model atau permintaan, bukan kunci: jangan ganti kunci.
 *
 * Efek samping: tidak ada (fungsi murni); pemanggil yang menerapkan pendinginan.
 *
 * Kalau diubah: memasukkan 5xx ke daftar "ganti kunci" membuat satu model yang sedang rusak dicoba berulang dengan setiap kunci (menghabiskan waktu). Menghapus pengecualian 403 input_blocked membuat konten yang diblokir kebijakan dicoba ulang dengan semua kunci dan semuanya didinginkan sia-sia.
 */
/** Putusan untuk satu jawaban non-2xx dari Numes. */
export function classifyNumesFailure(reply: NumesReply): NumesVerdict {
  // Destructuring: mengambil `status` dan `errorType` dari objek `reply` menjadi variabel biasa.
  const { status, errorType } = reply
  // 401 (kunci ditolak): ganti kunci, dinginkan 10 menit.
  if (status === 401) return { rotate: true, coolMs: NUMES_COOLDOWN_AUTH_MS, slow: false }
  // 402 (kredit atau batas belanja habis): ganti kunci, dinginkan 1 menit.
  if (status === 402) return { rotate: true, coolMs: NUMES_COOLDOWN_RATE_MS, slow: false }
  // 403: lihat jenis galatnya.
  if (status === 403) {
    // input_blocked (kebijakan isi) dan cors_forbidden tidak bergantung pada kunci: kunci lain gagal sama.
    if (errorType === 'input_blocked' || errorType === 'cors_forbidden') return { rotate: false, coolMs: 0, slow: false }
    // Selain dua jenis itu, 403 berarti kunci ditolak: ganti kunci, dinginkan 10 menit.
    return { rotate: true, coolMs: NUMES_COOLDOWN_AUTH_MS, slow: false }
  }
  // 429 (batas laju terlampaui):
  if (status === 429) {
    // Baca anjuran tunggu dari header Retry-After (ms, atau null bila tidak ada).
    const wait = retryAfterMs(reply.retryAfter)
    // `Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, wait))` = "jepit" (clamp) nilai `wait` ke rentang 1 detik sampai 5 menit.
    const coolMs = wait === null ? NUMES_COOLDOWN_RATE_MS : Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, wait))
    // Ganti kunci dengan pendinginan tadi.
    return { rotate: true, coolMs, slow: false }
  }
  // 408 (server menyerah menunggu modelnya): modelnya lambat, kunci lain sama saja.
  if (status === 408) return { rotate: false, coolMs: 0, slow: errorType !== 'cancelled' }
  // 5xx, 400, 404, 413, 415, 422 dan sejenisnya: modelnya atau permintaannya yang bermasalah, kunci lain tidak menolong.
  return { rotate: false, coolMs: 0, slow: false }
}

/**
 * NumesTransportError: tiga jenis galat transport. 'timeout' = batas waktu; 'network' = galat sambungan lain; 'unreachable' = server tidak terjangkau (DNS gagal, koneksi ditolak). Ketiganya tidak memicu penggantian kunci.
 */
export type NumesTransportError = 'timeout' | 'network' | 'unreachable'

/**
 * UNREACHABLE_CODES dan TIMEOUT_CODES: himpunan kode galat sistem (Node) untuk "server tidak terjangkau" (ENOTFOUND, ECONNREFUSED, EAI_AGAIN, ENETUNREACH, EHOSTUNREACH) dan "batas waktu" (ECONNABORTED, ETIMEDOUT, ESOCKETTIMEDOUT). `Set` dipakai agar pencarian `has(code)` cepat.
 */
const UNREACHABLE_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'])
// Kode galat jaringan yang berarti batas waktu habis.
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT'])

/**
 * classifyTransportError: mengelompokkan galat dari fetch atau axios menjadi NumesTransportError.
 *
 * Parameter: `error` apa pun yang dilempar (`unknown`).
 * Urutan pemeriksaan: (1) kode galat termasuk UNREACHABLE_CODES: 'unreachable'; (2) kode batas waktu, kode ERR_CANCELED, nama galat TimeoutError, AbortError, atau CanceledError, atau pesan memuat "timeout" atau "timed out": 'timeout'; (3) selain itu 'network'.
 *
 * Kalau diubah: ERR_CANCELED atau CanceledError muncul saat axios dibatalkan oleh batas waktu cadangan (AbortSignal.timeout), jadi dianggap 'timeout' juga; menghapusnya membuat pembatalan itu dianggap galat jaringan biasa dan modelnya tidak didinginkan.
 */
/** Galat dari fetch atau axios menjadi jenisnya. Server tidak terjangkau = jangan ganti kunci. */
export function classifyTransportError(error: unknown): NumesTransportError {
  // Type assertion: `error` bertipe `unknown`, diperlakukan sebagai objek yang mungkin punya `code`, `name`, `message` (semua opsional) atau `null`. `e?.code ?? ''` di bawah aman terhadap null dan undefined; `String(...)` mengubahnya menjadi teks.
  const e = error as { code?: unknown; name?: unknown; message?: unknown } | null
  // Kode galat (mis. `ECONNREFUSED`); `?? ''` mengganti null atau undefined dengan string kosong.
  const code = String(e?.code ?? '')
  // Alamat tidak terjangkau (DNS gagal, koneksi ditolak, jaringan atau host tak terjangkau): jenis `unreachable`.
  if (UNREACHABLE_CODES.has(code)) return 'unreachable'
  // Nama galat (mis. `AbortError`).
  const name = String(e?.name ?? '')
  // ERR_CANCELED/CanceledError: axios dibatalkan AbortSignal.timeout (cadangan batas waktu), jadi juga 'timeout'.
  if (
    // Kode batas waktu (`ECONNABORTED`, `ETIMEDOUT`, `ESOCKETTIMEDOUT`), atau...
    TIMEOUT_CODES.has(code) ||
    // ...pembatalan axios (`ERR_CANCELED`), atau...
    code === 'ERR_CANCELED' ||
    // ...nama `TimeoutError`, atau...
    name === 'TimeoutError' ||
    // ...nama `AbortError` (fetch dibatalkan oleh AbortSignal, termasuk timeout), atau...
    name === 'AbortError' ||
    // ...nama `CanceledError` (axios), atau...
    name === 'CanceledError' ||
    // Regex /timeout|timed out/i: cocok bila pesan galat memuat "timeout" atau "timed out" (flag `i` = abaikan besar kecil huruf). Cadangan untuk pustaka yang tidak memberi kode atau nama galat yang dikenal.
    /timeout|timed out/i.test(String(e?.message ?? ''))
  )
    // Salah satu kondisi di atas terpenuhi: jenis `timeout`.
    return 'timeout'
  // Selain itu galat jaringan umum: `network`.
  return 'network'
}

/**
 * RunNumesOptions: pilihan untuk `runWithNumesKeys`.
 *
 *   - label: nama entri rantai untuk log dan kunci pendinginan model, mis. "numes:z-ai/glm-5.3-flash:free". Jangan diisi kunci API.
 *   - log: fungsi pencatat (bawaan console.warn).
 *   - canContinue: dipanggil sebelum tiap percobaan tambahan; false = berhenti.
 *   - classifyError: pengelompok galat (bawaan classifyTransportError); disuntikkan agar tes mudah.
 *   - callTimeoutMs: batas waktu satu percobaan (bawaan DEFAULT_NUMES_CALL_TIMEOUT_MS).
 *   - limitMs: batas dari pemanggil (sisa anggaran total permintaan), dihitung ulang tiap percobaan; 0 = habis.
 *   - budget: NumesBudget bersama semua entri Numes dalam satu permintaan.
 */
export interface RunNumesOptions {
  /** Entri rantai untuk log, misalnya "numes:z-ai/glm-5.3-flash:free". Jangan isi dengan kunci. */
  label: string
  /** Bawaan: console.warn. */
  log?: (line: string) => void
  /** Dipanggil sebelum tiap percobaan tambahan; false = berhenti (anggaran waktu habis). */
  canContinue?: () => boolean
  // Pengelompok galat jaringan; bawaan `classifyTransportError`, bisa disuntik oleh tes.
  classifyError?: (error: unknown) => NumesTransportError
  /** Batas waktu satu percobaan Numes (ms). Bawaan DEFAULT_NUMES_CALL_TIMEOUT_MS. */
  callTimeoutMs?: number
  /** Batas dari pemanggil (sisa anggaran total permintaan, ms), dihitung ulang tiap percobaan. 0 = habis. */
  limitMs?: () => number
  /** Anggaran bersama semua entri Numes dalam satu permintaan. Tanpa ini hanya batas per percobaan yang berlaku. */
  budget?: NumesBudget
}

/**
 * NumesSkipReason: alasan tidak ada satu pun percobaan dilakukan: 'no_key' (tanpa kunci, atau semuanya didinginkan), 'model_cooling' (model sedang didinginkan karena lambat), 'budget' (anggaran waktu Numes habis).
 */
export type NumesSkipReason = 'no_key' | 'model_cooling' | 'budget'

/**
 * NumesRunResult<R>: hasil `runWithNumesKeys`. Generik `<R extends NumesReply>`: R adalah tipe jawaban apa pun asal punya bentuk NumesReply, sehingga pemanggil tetap mendapat tipe jawabannya sendiri (mis. berisi `data`).
 */
export interface NumesRunResult<R extends NumesReply> {
  /** Jawaban terakhir (2xx bila berhasil, selain itu jawaban gagal terakhir). null bila percobaan terakhir melempar galat. */
  reply: R | null
  /** Galat transport terakhir bila percobaan terakhir melempar, selain itu null. */
  error: unknown | null
  /** Nomor kunci (indeks, mulai 0) pada percobaan terakhir; null bila tidak ada percobaan. */
  keyIndex: number | null
  // Jumlah percobaan yang benar-benar dikirim (0 bila dilewati).
  attempts: number
  /** Alasan tidak ada satu pun percobaan: tanpa kunci, model sedang didinginkan karena lambat, atau anggaran waktu habis. */
  skipped?: NumesSkipReason
}

/**
 * runWithNumesKeys: menjalankan SATU panggilan model dengan kolam kunci.
 *
 * Parameter:
 *   - pool: kolam kunci (NumesKeyPool).
 *   - attempt: fungsi `(key, index, timeoutMs) => Promise<R>` milik pemanggil yang mengirim satu permintaan HTTP dengan batas waktu `timeoutMs` dan mengembalikan status (plus Retry-After dan error_type bila ada). Galat jaringan dilempar (throw).
 *   - opts: RunNumesOptions.
 * Nilai kembali: Promise<NumesRunResult<R>>: jawaban 2xx pertama, atau hasil percobaan terakhir bila semua kunci gagal (pemanggil lalu pindah ke model berikutnya).
 *
 * Langkah kerja:
 *   1. Bila model sedang didinginkan: lewati (`skipped: 'model_cooling'`).
 *   2. `pool.plan()` memberi urutan kunci; kosong: lewati (`'no_key'`).
 *   3. Hitung batas waktu per percobaan (`nextTimeoutMs`): batas Numes, sisa anggaran pemanggil, dan sisa anggaran Numes. 0 = jangan coba (`'budget'` bila belum ada percobaan sama sekali).
 *   4. Untuk tiap kunci: kirim lewat `attempt`, catat lama ke anggaran. Status 2xx: selesai. Selain itu `classifyNumesFailure`; kunci didinginkan; bila `slow` (408) model dilepas dan didinginkan; bila bukan masalah kunci, berhenti; bila tidak, lanjut ke kunci berikutnya.
 *   5. Galat jaringan: kelompokkan; bila 'unreachable' berhenti saja; selain itu model dilepas, dan bila 'timeout' model didinginkan juga. Berhenti (`break`), tidak mencoba kunci lain.
 *
 * Efek samping: memanggil `attempt` (permintaan HTTP), memanipulasi pendinginan di `pool`, menambah waktu di `budget`, dan menulis baris log (tanpa nilai kunci; hanya nomor kunci).
 *
 * Kalau diubah: kunci hanya diganti untuk 401, 402, 403 dan 429. Memperluasnya ke batas waktu membuat satu model lambat menghabiskan seluruh anggaran waktu (insiden 25 November 2026). `async/await`: fungsi ini mengembalikan Promise; `await attempt(...)` menunggu permintaan selesai tanpa memblokir proses.
 */
/**
 * Jalankan satu panggilan model dengan kolam kunci. `attempt(key, index, timeoutMs)` mengirim satu permintaan dengan
 * batas waktu `timeoutMs` dan mengembalikan status (dan Retry-After serta error_type bila ada); galat jaringan
 * dilempar. Mengembalikan jawaban 2xx pertama, atau hasil percobaan terakhir bila semua kunci gagal (pemanggil lalu
 * pindah ke model berikutnya).
 *
 * Kunci berikutnya hanya dicoba untuk status khas kunci (401/402/403/429). Batas waktu, galat sambungan, 408, 5xx, dan
 * galat permintaan melepas model ini saat itu juga. Batas waktu dan 408 juga mendinginkan model selama
 * NUMES_MODEL_COOLDOWN_MS, sehingga panggilan berikutnya melewatinya tanpa percobaan (`skipped: 'model_cooling'`).
 */
export async function runWithNumesKeys<R extends NumesReply>(
  // Kolam kunci yang dipakai.
  pool: NumesKeyPool,
  // Fungsi milik pemanggil: mengirim SATU permintaan HTTP dengan kunci, indeks kunci, dan batas waktu, lalu mengembalikan jawaban (status, Retry-After, error_type). Galat jaringan dilempar.
  attempt: (key: string, index: number, timeoutMs: number) => Promise<R>,
  // Opsi: label model, log, anggaran, dan lain-lain.
  opts: RunNumesOptions
// Hasil: `Promise<NumesRunResult<R>>` (async, jadi harus di-`await` oleh pemanggil).
): Promise<NumesRunResult<R>> {
  // `??` memakai nilai kanan hanya bila `opts.log` null atau undefined. Fungsi panah di kanan adalah pencatat bawaan yang menulis ke console.warn.
  const log = opts.log ?? ((line: string) => console.warn(line))
  // Pengelompok galat: bawaan atau yang disuntik.
  const classifyError = opts.classifyError ?? classifyTransportError
  // Fungsi pembantu `skip`: mencatat alasan lalu mengembalikan hasil "tidak ada percobaan" (`reply: null`, `attempts: 0`, `skipped: reason`).
  const skip = (reason: NumesSkipReason, why: string): NumesRunResult<R> => {
    // Catat alasan lewati di log, tanpa nilai kunci (hanya label model dan alasan).
    log(`[AI] ${opts.label}: ${why}, skipping`)
    // Kembalikan hasil kosong: tanpa jawaban, tanpa galat, tanpa percobaan, dengan alasan dilewati.
    return { reply: null, error: null, keyIndex: null, attempts: 0, skipped: reason }
  }
  // Pemeriksaan awal 1: bila model ini sedang didinginkan karena pernah lambat, jangan coba sama sekali (hemat waktu permintaan berikutnya).
  const coolingLeft = pool.modelCoolingLeftMs(opts.label)
  // Model sedang dingin (pernah terlalu lambat): lewati tanpa mencoba sama sekali.
  if (coolingLeft > 0) return skip('model_cooling', `model was too slow, cooling down ${Math.ceil(coolingLeft / 1000)}s more`)
  // Pemeriksaan awal 2: urutan kunci untuk panggilan ini. Daftar kosong berarti tidak ada kunci, atau semua sedang didinginkan.
  const order = pool.plan()
  // Tidak ada kunci siap: lewati; alasan di log dibedakan antara kolam kosong (tidak ada kunci dikonfigurasi) dan semua kunci sedang dingin.
  if (order.length === 0) return skip('no_key', pool.size === 0 ? 'no Numes key configured' : 'every Numes key is cooling down')
  // Batas waktu per percobaan: dari opsi bila positif, kalau tidak `DEFAULT_NUMES_CALL_TIMEOUT_MS` (12 detik).
  const perCallMs = opts.callTimeoutMs !== undefined && opts.callTimeoutMs > 0 ? opts.callTimeoutMs : DEFAULT_NUMES_CALL_TIMEOUT_MS
  /** Batas waktu percobaan berikutnya: batas Numes, sisa anggaran pemanggil, dan sisa anggaran Numes. 0 = jangan coba. */
  // Fungsi pembantu: batas waktu percobaan berikutnya. Mulai dari batas per percobaan, dipangkas sisa anggaran pemanggil (`opts.limitMs()`), lalu dipangkas anggaran Numes (`budget.callTimeoutMs`). Hasil 0 = jangan coba.
  const nextTimeoutMs = (): number => {
    // Mulai dari batas per percobaan.
    let ms = perCallMs
    // Bila pemanggil menyuplai batas (`limitMs`), yaitu sisa anggaran total permintaan:
    if (opts.limitMs) {
      // Ambil nilai sisa anggaran itu sekarang.
      const limit = opts.limitMs()
      // Tidak ada sisa (bukan angka positif): kembalikan 0 (jangan coba).
      if (!(limit > 0)) return 0
      // Turunkan batas percobaan agar tidak melebihi sisa anggaran pemanggil.
      ms = Math.min(ms, limit)
    }
    // Bila ada anggaran Numes bersama, minta batas dari `budget.callTimeoutMs` (bisa 0 bila anggaran habis); kalau tidak pakai batas ini.
    return opts.budget ? opts.budget.callTimeoutMs(ms) : ms
  }
  // Fungsi pembantu: melepas model ini. Bila `coolModelMs > 0`, model didinginkan di kolam; mengembalikan teks log (memuat nomor kunci "key i/n", bukan nilai kunci).
  const giveUp = (index: number, why: string, coolModelMs: number): string => {
    // Bila `coolModelMs` positif, dinginkan model di kolam agar panggilan berikutnya melewatinya.
    if (coolModelMs > 0) pool.coolModel(opts.label, coolModelMs)
    // Susun satu baris log tentang melepas model ini: nomor kunci (mulai 1) dari jumlah kunci, alasan, dan (bila didinginkan) lama dilewati dalam detik.
    return `[AI] ${opts.label} key ${index + 1}/${pool.size} -> ${why}, giving up on this model${coolModelMs > 0 ? ` (skipped for ${Math.round(coolModelMs / 1000)}s)` : ''}`
  }
  // Jawaban terakhir (awalnya tidak ada).
  let reply: R | null = null
  // Galat terakhir (awalnya tidak ada).
  let error: unknown | null = null
  // Indeks kunci pada percobaan terakhir.
  let keyIndex: number | null = null
  // Hitungan percobaan yang sudah dikirim.
  let attempts = 0
  // Loop utama: mencoba kunci sesuai urutan `order`. `break` menghentikan loop (model dilepas); lanjut ke iterasi berikutnya = mencoba kunci berikutnya.
  for (let i = 0; i < order.length; i++) {
    // Sebelum percobaan tambahan (bukan yang pertama), tanya pemanggil apakah masih boleh lanjut (anggaran waktu total permintaan).
    if (i > 0 && opts.canContinue && !opts.canContinue()) break
    // Hitung batas waktu percobaan ini.
    const timeoutMs = nextTimeoutMs()
    // Batas 0 berarti anggaran habis.
    if (timeoutMs <= 0) {
      // Kalau belum ada percobaan sama sekali, lewati dengan alasan `budget`.
      if (attempts === 0) return skip('budget', 'Numes time budget used up')
      // Kalau sudah ada percobaan sebelumnya, cukup catat di log bahwa anggaran habis.
      log(`[AI] ${opts.label}: Numes time budget used up, no more keys tried`)
      // Hentikan loop kunci.
      break
    }
    // Indeks kunci yang dicoba sekarang.
    const index = order[i]
    // `more` = masih ada kunci berikutnya sesudah ini.
    const more = i < order.length - 1
    // Awalan log: label model dan nomor kunci (mulai 1) dari jumlah kunci.
    const tag = `[AI] ${opts.label} key ${index + 1}/${pool.size}`
    // Naikkan hitungan percobaan.
    attempts++
    // Catat indeks kunci terakhir yang dicoba.
    keyIndex = index
    // Catat waktu mulai (hanya bila ada anggaran) untuk menghitung lama percobaan dan menambahkannya ke `budget.spend`.
    const startedAt = opts.budget ? opts.budget.now() : 0
    // Mulai blok `try` agar galat jaringan (yang dilempar `attempt`) ditangkap di `catch` di bawah.
    try {
      // Kirim permintaan lewat fungsi pemanggil dan tunggu (`await`) jawabannya, dengan kunci asli, indeksnya, dan batas waktu.
      const r = await attempt(pool.keys[index], index, timeoutMs)
      // Catat lama percobaan (sekarang - waktu mulai) ke anggaran bersama.
      if (opts.budget) opts.budget.spend(opts.budget.now() - startedAt)
      // Simpan jawaban sebagai jawaban terakhir.
      reply = r
      // Hapus galat lama karena kali ini ada jawaban.
      error = null
      // Jawaban 2xx berarti sukses: langsung kembalikan.
      if (r.status >= 200 && r.status < 300) return { reply, error, keyIndex, attempts }
      // Jawaban gagal: putuskan artinya, dinginkan kunci bila perlu (`pool.cool`), lalu cabang: `slow` = lepas dan dinginkan model; bukan `rotate` = lepas model tanpa mengganti kunci; selain itu lanjut ke kunci berikutnya.
      const verdict = classifyNumesFailure(r)
      // Dinginkan kunci sesuai putusan (0 berarti tidak didinginkan).
      pool.cool(index, verdict.coolMs)
      // Teks alasan untuk log: status HTTP dan, bila ada, jenis galat.
      const why = `HTTP ${r.status}${r.errorType ? ` (${r.errorType})` : ''}`
      // Putusan "lambat" (HTTP 408): lepas model ini, dinginkan model, dan jangan coba kunci lain.
      if (verdict.slow) {
        // Catat ke log lewat `giveUp` (yang sekaligus mendinginkan model).
        log(giveUp(index, why, NUMES_MODEL_COOLDOWN_MS))
        // Keluar dari loop kunci.
        break
      }
      // Putusan "bukan salah kunci" (400, 404, 5xx, dan sebagainya, atau 403 input_blocked): menggonta-ganti kunci tidak menolong.
      if (!verdict.rotate) {
        // Catat di log bahwa galat ini bukan karena kunci dan tidak dicoba dengan kunci lain.
        log(`${tag} -> ${why}, not caused by the key, not retrying with another key`)
        // Keluar dari loop kunci.
        break
      }
      // Putusan "ganti kunci": catat alasan, lama pendinginan bila ada, dan apakah masih ada kunci berikutnya; loop lalu lanjut ke kunci berikutnya.
      log(`${tag} -> ${why}${verdict.coolMs ? `, cooling down ${Math.round(verdict.coolMs / 1000)}s` : ''}${more ? ', trying next key' : ''}`)
    // Galat jaringan (permintaan dilempar sebagai exception): waktu tetap dicatat ke anggaran, galat dikelompokkan. 'unreachable' hanya dicatat; selain itu model dilepas (dan didinginkan bila 'timeout'). Dalam semua kasus loop berhenti: kunci lain tidak menolong.
    } catch (e) {
      // Galat dilempar: waktu tetap dicatat ke anggaran.
      if (opts.budget) opts.budget.spend(opts.budget.now() - startedAt)
      // Tidak ada jawaban.
      reply = null
      // Simpan galatnya agar pemanggil bisa membaca jenisnya.
      error = e
      // Kelompokkan galat: `timeout`, `network`, atau `unreachable`.
      const kind = classifyError(e)
      // Server tidak terjangkau (DNS atau koneksi ditolak): kunci lain tidak akan menolong.
      if (kind === 'unreachable') {
        // Catat di log: tidak dicoba dengan kunci lain.
        log(`${tag} -> server unreachable, not retrying with another key`)
      } else { // Jenis lain (timeout atau galat jaringan umum)
        // Batas waktu: modelnya yang lambat, kunci lain sama lambatnya. Didinginkan supaya permintaan berikutnya tidak menunggu lagi.
        // Lepas model ini; hanya galat `timeout` yang mendinginkan model, selama `NUMES_MODEL_COOLDOWN_MS`.
        log(giveUp(index, kind, kind === 'timeout' ? NUMES_MODEL_COOLDOWN_MS : 0))
      }
      // Dalam semua kasus galat jaringan: hentikan loop, tidak mencoba kunci lain.
      break
    }
  }
  // Kembalikan hasil percobaan terakhir: jawaban, galat, indeks kunci, jumlah percobaan.
  return { reply, error, keyIndex, attempts }
}
