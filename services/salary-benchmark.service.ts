/*
 * =====================================================================================================
 * services/salary-benchmark.service.ts  |  PEMBANDING GAJI UNTUK SATU LOWONGAN
 * =====================================================================================================
 *
 * PERAN FILE
 *   Menjawab "gaji lowongan seperti ini kira-kira berapa?" dengan statistik dari lowongan aktif lain di tabel `jobs` yang punya
 *   gaji dan judulnya mirip: persentil 25, median, persentil 75 (rupiah per bulan), jumlah sampel, dan median di kota yang sama.
 *   Ini statistik dari sampel lowongan yang tersimpan, bukan survei gaji. Mata uang dan periode lain tidak dicampur.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh api/routes/jobs.ts: GET /api/jobs/:id/salary-benchmark (prefix /api/jobs), hasilnya ditampilkan di detail
 *   lowongan di frontend. File ini memanggil services/private-job-access.ts (agar lowongan privat orang lain tidak bocor) dan
 *   membaca tabel `jobs` lewat klien Supabase. Hanya membaca, tidak menulis. Tes: tests/salary-benchmark.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip method Service yang menjalankan query Eloquent `Job::where(...)->orWhere('title','like',...)->get()` lalu menghitung
 *   persentil di PHP (seperti `collect($rows)->median()`).
 *
 * DAFTAR ISI
 *   MIN_SAMPLE, QUERY_LIMIT, STOPWORDS     konstanta
 *   titleKeywords()                        kata kunci peran dari judul
 *   percentile()                           persentil dengan interpolasi linear
 *   SalaryBenchmark                        tipe hasil
 *   midpoint(), CITY_NORMALIZE_MAP, cityOf(), cityAliasOf()   pembantu nilai tengah dan kota
 *   salaryBenchmark()                      fungsi utama
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Mengapa minimal 5 sampel (MIN_SAMPLE)?
 *   J: Dengan sampel sedikit, persentil tidak bermakna. `sufficient` bernilai false di bawah 5 sehingga UI tidak menampilkannya sebagai patokan.
 *   T: Bagaimana lowongan data uji tidak ikut menjadi pembanding?
 *   J: Baris tanpa external_url https, atau dari platform "httpbin" (data seed uji) dilewati, dan mata uang/periode selain IDR/bulan dibuang.
 *   T: Mengapa kata kunci judul hanya a-z0-9?
 *   J: Kata kunci disisipkan ke filter PostgREST (`title.ilike.%kata%`); membatasi karakter mencegah karakter spesial merusak atau menyuntik filter.
 */
// SupabaseClient = tipe klien Supabase (akses database Postgres lewat REST), analog koneksi DB/query builder Laravel. `import type` = hanya tipe.
import type { SupabaseClient } from '@supabase/supabase-js'
// Dari private-job-access.ts: isJobAccessibleToUser (apakah lowongan boleh dibaca pengguna), isMissingVisibilityColumnError (galat kolom visibility
// belum ada di DB), selectJobWithVisibility (ambil satu baris jobs beserta kolom visibilitas).
import {
  isJobAccessibleToUser,
  isMissingVisibilityColumnError,
  selectJobWithVisibility,
} from './private-job-access.js'

/**
 * Salary Benchmark — pembanding gaji untuk satu lowongan, dihitung dari lowongan aktif lain di tabel `jobs`
 * yang punya gaji dan judulnya mirip. Hanya rupiah per bulan (satuan paling umum di data; mata uang atau periode
 * lain tidak dicampur). Ini statistik dari sampel lowongan yang tersimpan, bukan survei gaji.
 *
 * Kemiripan judul: kata kunci peran diambil dari judul lowongan (tanpa kata tingkat jabatan dan kata umum),
 * baris pembanding harus memuat paling sedikit satu kata kunci; bila ada >= 5 baris yang memuat >= 2 kata kunci,
 * hanya baris itu yang dipakai. Nilai tiap baris = titik tengah (min + max) / 2.
 */

// Jumlah pembanding minimum agar persentil layak ditampilkan (sufficient = n >= MIN_SAMPLE). Juga dipakai memutuskan apakah memakai himpunan "kuat" (>= 2 kata kunci cocok).
export const MIN_SAMPLE = 5
// Batas baris yang diambil dari database per pencarian pembanding (`.limit(1000)`).
const QUERY_LIMIT = 1000

/** Kata yang tidak menunjukkan peran: tingkat jabatan, jenis kontrak, penghubung. */
// Kata yang bukan menunjukkan peran (tingkat jabatan, jenis kontrak, penghubung, kota): dibuang dari kata kunci supaya "Senior Backend Engineer" dan "Backend Engineer" dianggap peran yang sama.
const STOPWORDS = new Set([
  'senior', 'junior', 'sr', 'jr', 'staff', 'intern', 'internship', 'magang', 'lead', 'head',
  'ii', 'iii', 'iv', 'dan', 'and', 'of', 'for', 'the', 'contract', 'kontrak', 'full', 'time', 'part', 'fulltime', 'parttime',
  'remote', 'hybrid', 'onsite', 'wfh', 'wfo', 'urgent', 'hiring', 'dibutuhkan', 'lowongan', 'jakarta', 'indonesia',
])

/** Kata kunci peran dari judul: huruf kecil, hanya a-z0-9 (aman untuk filter PostgREST), tanpa stopword, >= 3 huruf. */
// Langkah: huruf kecil; pecah di rangkaian karakter selain a-z0-9 (`/[^a-z0-9]+/`); simpan token >= 3 huruf yang bukan STOPWORDS; buat unik
// (`new Set`) dan ambil paling banyak 6 (`slice(0, 6)`). Hanya a-z0-9 agar aman disisipkan ke filter PostgREST.
export function titleKeywords(title: unknown): string[] {
  const tokens = String(title ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
  return [...new Set(tokens)].slice(0, 6)
}

/** Persentil dengan interpolasi linear (metode umum "R-7"). `sorted` harus terurut naik dan tidak kosong. */
// Rumus: pos = (n - 1) * p; lo = lantai(pos); hi = langit-langit(pos); hasil = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo). Contoh: [10,20,30,40]
// p=0.5 -> pos=1.5 -> 20 + (30-20)*0.5 = 25. Larik kosong -> NaN; satu elemen -> elemen itu. Kalau diubah: metode persentil lain (nearest rank) memberi angka berbeda.
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN
  if (sorted.length === 1) return sorted[0]
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

// Bentuk hasil benchmark: n (jumlah pembanding), p25/median/p75 (null bila tidak ada data), currency 'IDR' dan period 'month' (tetap),
// keywords (kata kunci yang dipakai), sufficient, city, same_city_n, same_city_median.
export interface SalaryBenchmark {
  /** Jumlah lowongan pembanding. */
  n: number
  p25: number | null
  median: number | null
  p75: number | null
  currency: 'IDR'
  period: 'month'
  keywords: string[]
  /** true bila n >= 5; di bawah itu angka persentil tidak layak ditampilkan sebagai patokan. */
  sufficient: boolean
  /** Kota lowongan ini (segmen pertama lokasi, huruf kecil), null bila tidak ada. */
  city: string | null
  /** Jumlah lowongan pembanding di kota yang sama. */
  same_city_n: number
  /** Median gaji pembanding di kota yang sama, null bila tidak ada. */
  same_city_median: number | null
}

// Titik tengah gaji satu baris: (min + max) / 2; bila max kosong dipakai min. Tidak terbatas -> NaN (dibuang pemanggil).
const midpoint = (r: { salary_min?: any; salary_max?: any }) => {
  const lo = Number(r.salary_min)
  const hi = r.salary_max == null ? lo : Number(r.salary_max)
  return Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : NaN
}

// Peta alias kota ke nama baku (Jakarta Selatan/Jaksel -> jakarta; Jogja/Sleman/Bantul -> yogyakarta; sby -> surabaya, dst.) supaya hitungan "kota yang sama" tidak terpecah.
const CITY_NORMALIZE_MAP: Record<string, string> = {
  'jakarta selatan': 'jakarta',
  'jakarta pusat': 'jakarta',
  'jakarta barat': 'jakarta',
  'jakarta timur': 'jakarta',
  'jakarta utara': 'jakarta',
  'dki jakarta': 'jakarta',
  'south jakarta': 'jakarta',
  'central jakarta': 'jakarta',
  'west jakarta': 'jakarta',
  'east jakarta': 'jakarta',
  'north jakarta': 'jakarta',
  jaksel: 'jakarta',
  jakpus: 'jakarta',
  jakbar: 'jakarta',
  jaktim: 'jakarta',
  jakut: 'jakarta',
  jogja: 'yogyakarta',
  yogya: 'yogyakarta',
  'di yogyakarta': 'yogyakarta',
  'daerah istimewa yogyakarta': 'yogyakarta',
  sleman: 'yogyakarta',
  bantul: 'yogyakarta',
  sby: 'surabaya',
  bdg: 'bandung',
  smg: 'semarang',
  solo: 'surakarta',
}

/** Segmen kota pertama apa adanya (lowercase) untuk tampilan `city`. */
// Kota = bagian lokasi sebelum koma pertama (`split(',')[0]`), huruf kecil, spasi dirapikan; kosong -> null.
export const cityOf = (location: unknown): string | null => {
  const raw = String(location ?? '').split(',')[0].trim().toLowerCase().replace(/\s+/g, ' ')
  return raw || null
}

/** Normalisasi alias kota agar "Jakarta Selatan" / "Jaksel" cocok dengan "Jakarta" untuk hitungan `same_city_*` (47.3 P3-02). */
// Kota sesudah diseragamkan lewat CITY_NORMALIZE_MAP (`?? raw` = pakai apa adanya bila tidak ada alias).
export const cityAliasOf = (location: unknown): string | null => {
  const raw = cityOf(location)
  if (!raw) return null
  return CITY_NORMALIZE_MAP[raw] ?? raw
}

// Membulatkan ke bilangan bulat rupiah.
const round = (n: number) => Math.round(n)

/** null bila lowongan tidak ada atau lowongan privat milik pengguna lain. Galat DB dilempar ke pemanggil (rute menjawab 500). */
export async function salaryBenchmark(
  db: SupabaseClient,
  jobId: string,
  opts?: { userId?: string }
): Promise<SalaryBenchmark | null> {
  /*
   * Langkah kerja salaryBenchmark (penjelasan, kode di bawah tidak berubah):
   *   1. Ambil lowongan (id, title, location). Galat kode '22P02' (format UUID tidak valid) -> null (dianggap tidak ditemukan); galat lain dilempar.
   *   2. Lowongan tidak ada, atau privat milik pengguna lain -> null.
   *   3. Kata kunci judul; kota; objek `empty` (hasil kosong). Tanpa kata kunci -> kembalikan `empty`.
   *   4. Query pembanding (padanan SQL):
   *        SELECT id, title, location, salary_min, salary_max, salary_currency, salary_period, external_url, platform_source[, visibility, created_by]
   *        FROM jobs
   *        WHERE status = 'active' AND salary_min > 0
   *          AND (salary_currency = 'IDR' OR salary_currency IS NULL)
   *          AND (salary_period = 'month' OR salary_period IS NULL)
   *          AND (title ILIKE '%kata1%' OR title ILIKE '%kata2%' ...)
   *        LIMIT 1000
   *      Bila kolom visibilitas belum ada (galat atau exception), query diulang tanpa kolom itu.
   *   5. Buang baris privat milik orang lain, lalu saring lagi di sisi aplikasi: bukan lowongan ini sendiri; external_url harus https; bukan platform
   *      "httpbin" (data uji); mata uang/periode bila terisi harus IDR/bulan; titik tengah > 0; judul memuat minimal satu kata kunci (hits >= 1).
   *   6. Bila ada >= MIN_SAMPLE baris yang memuat >= 2 kata kunci, hanya baris itu dipakai ("kuat"); selain itu semua kandidat.
   *   7. Urutkan titik tengah naik, hitung p25, median, p75 (dibulatkan), sufficient = n >= 5; juga median untuk kota yang sama.
   * Kalau diubah: mengganti `.or(title.ilike...)` menjadi `.and(...)` hanya mengambil judul yang memuat SEMUA kata kunci sehingga sampel jauh lebih sedikit.
   */
  const { data: job, error: jobErr } = await selectJobWithVisibility(db, jobId, 'id, title, location')
  if (jobErr) {
    if (jobErr.code === '22P02') return null
    throw new Error(jobErr.message)
  }
  if (!job) return null
  if (opts?.userId !== undefined && !isJobAccessibleToUser(job, opts.userId)) {
    return null
  }

  const keywords = titleKeywords(job.title)
  const city = cityOf(job.location)
  const cityKey = cityAliasOf(job.location)
  const empty: SalaryBenchmark = {
    n: 0, p25: null, median: null, p75: null, currency: 'IDR', period: 'month', keywords,
    sufficient: false, city, same_city_n: 0, same_city_median: null,
  }
  if (keywords.length === 0) return empty

  const basePeerCols = 'id, title, location, salary_min, salary_max, salary_currency, salary_period, external_url, platform_source'
  const queryPeers = (cols: string) =>
    db
      .from('jobs')
      .select(cols)
      .eq('status', 'active')
      .gt('salary_min', 0)
      .or('salary_currency.eq.IDR,salary_currency.is.null')
      .or('salary_period.eq.month,salary_period.is.null')
      .or(keywords.map((k) => `title.ilike.%${k}%`).join(','))
      .limit(QUERY_LIMIT)

  // Dua jalur fallback kolom visibilitas: (a) Supabase mengembalikan { error } berisi galat kolom hilang; (b) pemanggilan melempar exception dengan galat itu.
  let peerRes: { data: any; error: any }
  try {
    peerRes = await queryPeers(`${basePeerCols}, visibility, created_by`)
    if (peerRes.error && isMissingVisibilityColumnError(peerRes.error)) {
      peerRes = await queryPeers(basePeerCols)
    }
  } catch (err) {
    if (isMissingVisibilityColumnError(err)) {
      peerRes = await queryPeers(basePeerCols)
    } else {
      throw err
    }
  }
  const { data: rawPeers, error } = peerRes
  if (error) throw new Error(error.message)
  const data = (rawPeers ?? []).filter((r: any) => isJobAccessibleToUser(r, opts?.userId))

  // Kandidat pembanding: mid (titik tengah gaji), hits (jumlah kata kunci yang cocok di judul), cityKey (kota seragam).
  type Cand = { mid: number; hits: number; cityKey: string | null }
  const cands: Cand[] = []
  for (const r of (data ?? []) as any[]) {
    if (r.id === jobId) continue
    // Hanya lowongan nyata. Baris seed UAT tidak punya external_url, gajinya bulat (5–20 jt), dan periodenya
    // 'monthly'; satu baris uji memakai platform httpbin (cek database 20 November 2026). Data itu tidak boleh
    // menjadi pembanding gaji.
    if (typeof r.external_url !== 'string' || !r.external_url.startsWith('https://')) continue
    if (String(r.platform_source ?? '').toLowerCase() === 'httpbin') continue
    // Pengaman kedua di sisi aplikasi: filter DB bisa saja tidak ketat (mata uang/periode kosong dianggap rupiah/bulan).
    if (r.salary_currency != null && String(r.salary_currency).toUpperCase() !== 'IDR') continue
    if (r.salary_period != null && r.salary_period !== 'month') continue
    const mid = midpoint(r)
    if (!(mid > 0)) continue
    const t = String(r.title ?? '').toLowerCase()
    const hits = keywords.filter((k) => t.includes(k)).length
    if (hits === 0) continue
    cands.push({ mid, hits, cityKey: cityAliasOf(r.location) })
  }

  const strong = cands.filter((c) => c.hits >= 2)
  const used = strong.length >= MIN_SAMPLE ? strong : cands
  const sorted = used.map((c) => c.mid).sort((a, b) => a - b)
  const local = used.filter((c) => cityKey !== null && c.cityKey === cityKey).map((c) => c.mid).sort((a, b) => a - b)

  // Spread `...empty` menyalin semua properti hasil kosong lalu ditimpa nilai yang dihitung (n, p25, median, p75, sufficient, same_city_*).
  return {
    ...empty,
    n: sorted.length,
    p25: sorted.length ? round(percentile(sorted, 0.25)) : null,
    median: sorted.length ? round(percentile(sorted, 0.5)) : null,
    p75: sorted.length ? round(percentile(sorted, 0.75)) : null,
    sufficient: sorted.length >= MIN_SAMPLE,
    same_city_n: local.length,
    same_city_median: local.length ? round(percentile(local, 0.5)) : null,
  }
}
