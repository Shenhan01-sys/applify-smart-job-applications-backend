/*
 * PENCARIAN CADANGAN PER KATA (mcp/shared/token-fallback.ts)
 *
 * PERAN FILE
 * Portal lowongan (Dealls, Glints, Kalibrr, JobStreet) mencocokkan kata kunci sebagai SATU frasa di sisi server. Kueri hasil profil seperti
 * "MySQL PostgreSQL Supabase" hampir selalu menghasilkan 0 lowongan, padahal "MySQL" saja menghasilkan puluhan. File ini membungkus pencarian:
 * jalankan kueri utuh dulu; bila kosong, ulangi dengan paling banyak 3 kata terdepan lalu gabungkan hasilnya tanpa duplikat.
 *
 * POSISI DI ALUR APPLIFY
 * Dipanggil oleh klien portal di mcp/dealls, glints, kalibrr, jobstreet di dalam `searchJobs`. Hasil gabungan lalu diurutkan oleh `keywordScore`
 * di services/job-aggregation.service.ts. Memanggil `tokenize` dari mcp/shared/utils.ts untuk memecah kueri menjadi kata bermakna.
 *
 * ANALOGI LARAVEL
 * Seperti pencarian Scout/`LIKE` yang dicoba ulang dengan kata yang lebih sederhana bila hasil pertama kosong. Tidak ada padanan langsung; ini logika bisnis murni.
 *
 * DAFTAR ISI
 * - `MAX_FALLBACK_TOKENS` : jumlah kata cadangan maksimal (3).
 * - `fallbackTokens` : memilih kata untuk pencarian ulang.
 * - `TokenFallbackResult` : bentuk hasil. `searchWithTokenFallback` : fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * - "Kenapa hanya 3 kata?" Membatasi jumlah permintaan tambahan ke portal (tiap kata = satu panggilan HTTP) dan menjaga relevansi. Kata judul diutamakan karena kueri profil berformat "judul skill1 skill2 skill3".
 * - "Kapan pencarian per kata tidak dijalankan?" Bila kueri utuh sudah berhasil, bila hanya ada satu kata (mengulangnya sia-sia), atau bila pemanggil memberi `canRetry` yang mengembalikan false (mis. jalur browser yang mahal).
 * - "Bagaimana galat ditangani?" Galat kueri utuh dilempar apa adanya. Galat satu kata diabaikan selama ada kata lain berhasil; bila SEMUA kata gagal, galat pertama dilempar agar tampil di statistik sumber, bukan disamarkan sebagai "0 hasil".
 */
import { tokenize } from './utils.js'

/**
 * Pencarian portal dengan cadangan per kata.
 *
 * Portal (Dealls, Glints, Kalibrr, JobStreet) mencocokkan kueri di server sebagai satu frasa. Kueri dari profil
 * seperti "MySQL PostgreSQL Supabase" hampir selalu menghasilkan 0 lowongan, padahal satu kata saja ("MySQL")
 * menghasilkan puluhan. Bila kueri utuh kosong, pencarian diulang dengan paling banyak MAX_FALLBACK_TOKENS kata
 * terdepan (kata judul lebih dulu karena kueri dari profil berformat "judul skill1 skill2 skill3"), lalu hasilnya
 * digabung tanpa duplikat. Urutan akhir ditentukan keywordScore di job-aggregation.service.ts.
 */
// Jumlah maksimal kata untuk pencarian ulang.
export const MAX_FALLBACK_TOKENS = 3

// (Penjelasan tambahan.) `tokenize(keywords)` memecah kueri menjadi kata bermakna; `new Set(...)` membuang duplikat; `[...set]` mengubahnya kembali menjadi array. Bila hasilnya hanya satu kata, dikembalikan array kosong (tanpa pencarian ulang); selain itu ambil `max` kata pertama (`slice(0, max)`).
/**
 * Kata untuk pencarian ulang: token bermakna tanpa duplikat, maksimal `max`. Kosong bila kueri hanya punya satu
 * token, karena mengulang satu kata yang sama dengan kueri awal hanya membuang satu permintaan.
 */
export function fallbackTokens(keywords?: string, max = MAX_FALLBACK_TOKENS): string[] {
  // Pecah kueri menjadi kata bermakna dan buang duplikat (Set), lalu ubah kembali menjadi array.
  const tokens = [...new Set(tokenize(keywords))]
  // Hanya bila ada lebih dari satu kata: kembalikan paling banyak `max` kata pertama; selain itu array kosong (tidak ada
  // gunanya mengulang).
  return tokens.length > 1 ? tokens.slice(0, max) : []
}  // akhir: export function fallbackTokens(keywords?: string, max =...

// Hasil pencarian: `jobs` (daftar hasil), `mode` ('full' bila kueri utuh dipakai apa adanya, 'tokens' bila beralih ke pencarian per kata), `tokens` (kata yang dicoba pada mode 'tokens'). `<T>` = generics tipe item lowongan.
export interface TokenFallbackResult<T> {
  jobs: T[]  // daftar hasil pencarian
  /** 'full' = kueri utuh dipakai apa adanya; 'tokens' = kueri utuh kosong sehingga pencarian per kata dijalankan. */
  mode: 'full' | 'tokens'
  /** Kata yang dicoba pada mode 'tokens'. */
  tokens: string[]
}  // akhir: export interface TokenFallbackResult<T>

// (Penjelasan tambahan.) Parameter: `keywords` (kueri utuh), `run` (fungsi yang menjalankan SATU pencarian ke portal dan mengembalikan daftar item), `canRetry` (bawaan selalu true).
// `T extends { url?: string; id?: string }`: item boleh bertipe apa saja asal punya `url` dan/atau `id` opsional (dipakai sebagai kunci deduplikasi).
// Langkah kerja:
// 1. `full = await run(keywords)`; bila ada hasil, selesai (mode 'full').
// 2. Bila kosong dan `canRetry()` benar, ambil kata cadangan; tanpa kata, selesai dengan hasil kosong.
// 3. Untuk tiap kata (berurutan, bukan paralel, agar tidak membebani portal): jalankan `run(kata)`, gabungkan hasilnya; kunci duplikat = URL (huruf kecil) atau id bila URL kosong.
// 4. Hitung kegagalan; bila semua kata gagal, lempar galat pertama (`firstError ??= err` menyimpan hanya galat pertama).
// Kalau diubah: mengubah loop menjadi paralel mempercepat tetapi dapat memicu pembatasan dari portal; menghapus dedup membuat lowongan yang sama muncul berkali-kali.
/**
 * Jalankan `run(kueri utuh)`; bila hasilnya kosong, jalankan `run(kata)` berurutan untuk tiap kata cadangan dan
 * gabungkan berdasarkan URL (cadangan: id). Kegagalan kueri utuh dilempar apa adanya (penanganan galat milik
 * pemanggil). Kegagalan satu kata diabaikan selama ada kata lain yang berhasil; bila semua kata gagal, galat
 * pertama dilempar supaya tampil di statistik sumber, bukan disamarkan sebagai 0 hasil.
 * `canRetry` (opsional) dicek setelah kueri utuh kosong; false = tidak ada pencarian per kata (mis. jalur
 * browser yang mahal).
 */
export async function searchWithTokenFallback<T extends { url?: string; id?: string }>(
  keywords: string | undefined,  // kueri utuh dari pengguna
  run: (query: string | undefined) => Promise<T[]>,  // fungsi yang menjalankan satu pencarian ke portal
  canRetry: () => boolean = () => true,  // pengatur apakah boleh mencoba per kata (bawaan boleh)
): Promise<TokenFallbackResult<T>> {  // hasil: daftar, mode, dan kata yang dicoba
  // Coba dulu kueri utuh.
  const full = await run(keywords)
  // Ada hasil: kembalikan apa adanya (mode 'full').
  if (full.length > 0) return { jobs: full, mode: 'full', tokens: [] }
  // Kueri utuh kosong: ambil kata-kata cadangan bila boleh mengulang.
  const tokens = canRetry() ? fallbackTokens(keywords) : []
  // Tidak ada kata cadangan: kembalikan hasil kosong dari kueri utuh.
  if (tokens.length === 0) return { jobs: full, mode: 'full', tokens: [] }

  // Hasil gabungan dari semua kata.
  const merged: T[] = []
  // Kunci yang sudah dilihat, untuk membuang duplikat.
  const seen = new Set<string>()
  // Hitungan pencarian per kata yang gagal.
  let failures = 0
  // Galat pertama yang terjadi (untuk dilempar bila semua gagal).
  let firstError: unknown
  // Coba tiap kata satu per satu.
  for (const token of tokens) {
    // Satu kata dicoba dalam try supaya kegagalannya tidak menghentikan kata lain.
    try {
      // Jalankan pencarian untuk kata itu dan telusuri tiap lowongan.
      for (const job of await run(token)) {
        // Kunci duplikat: URL atau id dalam huruf kecil.
        const key = String(job.url || job.id || '').toLowerCase()
        // Kunci sudah pernah dilihat: lewati lowongan ini.
        if (key && seen.has(key)) continue
        // Catat kunci baru.
        if (key) seen.add(key)
        // Tambahkan lowongan ke hasil gabungan.
        merged.push(job)
      }  // akhir: for (const job of await run(token))
    // Pencarian satu kata gagal:
    } catch (err) {
      // Hitung kegagalan.
      failures++
      // Simpan galat pertama (`??=` mengisi hanya bila masih kosong).
      firstError ??= err
    }  // akhir: catch (err)
  }  // akhir: for (const token of tokens)
  // Semua kata gagal: lempar galat pertama supaya pemanggil tahu pencarian gagal total.
  if (failures === tokens.length) throw firstError
  // Kembalikan hasil gabungan dengan mode 'tokens'.
  return { jobs: merged, mode: 'tokens', tokens }
}
