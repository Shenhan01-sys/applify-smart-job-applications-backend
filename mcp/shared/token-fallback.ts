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
export const MAX_FALLBACK_TOKENS = 3

/**
 * Kata untuk pencarian ulang: token bermakna tanpa duplikat, maksimal `max`. Kosong bila kueri hanya punya satu
 * token, karena mengulang satu kata yang sama dengan kueri awal hanya membuang satu permintaan.
 */
export function fallbackTokens(keywords?: string, max = MAX_FALLBACK_TOKENS): string[] {
  const tokens = [...new Set(tokenize(keywords))]
  return tokens.length > 1 ? tokens.slice(0, max) : []
}

export interface TokenFallbackResult<T> {
  jobs: T[]
  /** 'full' = kueri utuh dipakai apa adanya; 'tokens' = kueri utuh kosong sehingga pencarian per kata dijalankan. */
  mode: 'full' | 'tokens'
  /** Kata yang dicoba pada mode 'tokens'. */
  tokens: string[]
}

/**
 * Jalankan `run(kueri utuh)`; bila hasilnya kosong, jalankan `run(kata)` berurutan untuk tiap kata cadangan dan
 * gabungkan berdasarkan URL (cadangan: id). Kegagalan kueri utuh dilempar apa adanya (penanganan galat milik
 * pemanggil). Kegagalan satu kata diabaikan selama ada kata lain yang berhasil; bila semua kata gagal, galat
 * pertama dilempar supaya tampil di statistik sumber, bukan disamarkan sebagai 0 hasil.
 * `canRetry` (opsional) dicek setelah kueri utuh kosong; false = tidak ada pencarian per kata (mis. jalur
 * browser yang mahal).
 */
export async function searchWithTokenFallback<T extends { url?: string; id?: string }>(
  keywords: string | undefined,
  run: (query: string | undefined) => Promise<T[]>,
  canRetry: () => boolean = () => true,
): Promise<TokenFallbackResult<T>> {
  const full = await run(keywords)
  if (full.length > 0) return { jobs: full, mode: 'full', tokens: [] }
  const tokens = canRetry() ? fallbackTokens(keywords) : []
  if (tokens.length === 0) return { jobs: full, mode: 'full', tokens: [] }

  const merged: T[] = []
  const seen = new Set<string>()
  let failures = 0
  let firstError: unknown
  for (const token of tokens) {
    try {
      for (const job of await run(token)) {
        const key = String(job.url || job.id || '').toLowerCase()
        if (key && seen.has(key)) continue
        if (key) seen.add(key)
        merged.push(job)
      }
    } catch (err) {
      failures++
      firstError ??= err
    }
  }
  if (failures === tokens.length) throw firstError
  return { jobs: merged, mode: 'tokens', tokens }
}
