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
  isJobAccessibleToUser,  // cek apakah lowongan boleh dilihat pengguna
  isMissingVisibilityColumnError,  // deteksi galat kolom visibilitas hilang
  selectJobWithVisibility,  // ambil lowongan dengan aturan visibilitas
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
  'senior', 'junior', 'sr', 'jr', 'staff', 'intern', 'internship', 'magang', 'lead', 'head',  // tingkat jabatan dan kata umum
  'ii', 'iii', 'iv', 'dan', 'and', 'of', 'for', 'the', 'contract', 'kontrak', 'full', 'time', 'part', 'fulltime', 'parttime',  // angka romawi, kata sambung, dan jenis kerja
  'remote', 'hybrid', 'onsite', 'wfh', 'wfo', 'urgent', 'hiring', 'dibutuhkan', 'lowongan', 'jakarta', 'indonesia',  // kata pemikat dan nama kota umum
])

/** Kata kunci peran dari judul: huruf kecil, hanya a-z0-9 (aman untuk filter PostgREST), tanpa stopword, >= 3 huruf. */
// Langkah: huruf kecil; pecah di rangkaian karakter selain a-z0-9 (`/[^a-z0-9]+/`); simpan token >= 3 huruf yang bukan STOPWORDS; buat unik
// (`new Set`) dan ambil paling banyak 6 (`slice(0, 6)`). Hanya a-z0-9 agar aman disisipkan ke filter PostgREST.
export function titleKeywords(title: unknown): string[] {
  // Mulai dari judul sebagai teks.
  const tokens = String(title ?? '')
    .toLowerCase()  // huruf kecil
    .split(/[^a-z0-9]+/)  // pecah di rangkaian karakter selain huruf dan angka
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))  // ambil kata minimal 3 huruf yang bukan kata umum
  // Buang duplikat, ambil paling banyak 6 kata kunci.
  return [...new Set(tokens)].slice(0, 6)
}

/** Persentil dengan interpolasi linear (metode umum "R-7"). `sorted` harus terurut naik dan tidak kosong. */
// Rumus: pos = (n - 1) * p; lo = lantai(pos); hi = langit-langit(pos); hasil = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo). Contoh: [10,20,30,40]
// p=0.5 -> pos=1.5 -> 20 + (30-20)*0.5 = 25. Larik kosong -> NaN; satu elemen -> elemen itu. Kalau diubah: metode persentil lain (nearest rank) memberi angka berbeda.
export function percentile(sorted: number[], p: number): number {
  // Tidak ada data: tidak ada angka (NaN).
  if (sorted.length === 0) return NaN
  // Satu data: itu sendiri.
  if (sorted.length === 1) return sorted[0]
  // Posisi pecahan dalam urutan: (n - 1) x p.
  const pos = (sorted.length - 1) * p
  // Indeks lantai.
  const lo = Math.floor(pos)
  // Indeks langit-langit.
  const hi = Math.ceil(pos)
  // Interpolasi linear antara dua nilai terdekat.
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

// Bentuk hasil benchmark: n (jumlah pembanding), p25/median/p75 (null bila tidak ada data), currency 'IDR' dan period 'month' (tetap),
// keywords (kata kunci yang dipakai), sufficient, city, same_city_n, same_city_median.
export interface SalaryBenchmark {
  /** Jumlah lowongan pembanding. */
  n: number
  p25: number | null  // persentil ke-25 (rupiah per bulan)
  median: number | null  // median
  p75: number | null  // persentil ke-75
  currency: 'IDR'  // mata uang tetap IDR
  period: 'month'  // periode tetap per bulan
  keywords: string[]  // kata kunci yang dipakai mencari pembanding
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
  // Gaji minimum sebagai angka.
  const lo = Number(r.salary_min)
  // Gaji maksimum; bila kosong pakai minimum.
  const hi = r.salary_max == null ? lo : Number(r.salary_max)
  // Titik tengah bila keduanya angka sah; selain itu NaN.
  return Number.isFinite(lo) && Number.isFinite(hi) ? (lo + hi) / 2 : NaN
}

// Peta alias kota ke nama baku (Jakarta Selatan/Jaksel -> jakarta; Jogja/Sleman/Bantul -> yogyakarta; sby -> surabaya, dst.) supaya hitungan "kota yang sama" tidak terpecah.
const CITY_NORMALIZE_MAP: Record<string, string> = {
  'jakarta selatan': 'jakarta',  // Jakarta Selatan
  'jakarta pusat': 'jakarta',  // Jakarta Pusat
  'jakarta barat': 'jakarta',  // Jakarta Barat
  'jakarta timur': 'jakarta',  // Jakarta Timur
  'jakarta utara': 'jakarta',  // Jakarta Utara
  'dki jakarta': 'jakarta',  // DKI Jakarta
  'south jakarta': 'jakarta',  // South Jakarta
  'central jakarta': 'jakarta',  // Central Jakarta
  'west jakarta': 'jakarta',  // West Jakarta
  'east jakarta': 'jakarta',  // East Jakarta
  'north jakarta': 'jakarta',  // North Jakarta
  jaksel: 'jakarta',  // singkatan Jakarta Selatan
  jakpus: 'jakarta',  // singkatan Jakarta Pusat
  jakbar: 'jakarta',  // singkatan Jakarta Barat
  jaktim: 'jakarta',  // singkatan Jakarta Timur
  jakut: 'jakarta',  // singkatan Jakarta Utara
  jogja: 'yogyakarta',  // Jogja
  yogya: 'yogyakarta',  // Yogya
  'di yogyakarta': 'yogyakarta',  // DI Yogyakarta
  'daerah istimewa yogyakarta': 'yogyakarta',  // Daerah Istimewa Yogyakarta
  sleman: 'yogyakarta',  // Sleman
  bantul: 'yogyakarta',  // Bantul
  sby: 'surabaya',  // singkatan Surabaya
  bdg: 'bandung',  // singkatan Bandung
  smg: 'semarang',  // singkatan Semarang
  solo: 'surakarta',  // Solo
}

/** Segmen kota pertama apa adanya (lowercase) untuk tampilan `city`. */
// Kota = bagian lokasi sebelum koma pertama (`split(',')[0]`), huruf kecil, spasi dirapikan; kosong -> null.
export const cityOf = (location: unknown): string | null => {
  // Ambil bagian lokasi sebelum koma pertama, huruf kecil, spasi dirapatkan.
  const raw = String(location ?? '').split(',')[0].trim().toLowerCase().replace(/\s+/g, ' ')
  // Kosong menjadi null.
  return raw || null
}

/** Normalisasi alias kota agar "Jakarta Selatan" / "Jaksel" cocok dengan "Jakarta" untuk hitungan `same_city_*` (47.3 P3-02). */
// Kota sesudah diseragamkan lewat CITY_NORMALIZE_MAP (`?? raw` = pakai apa adanya bila tidak ada alias).
export const cityAliasOf = (location: unknown): string | null => {
  // Kota dari lokasi.
  const raw = cityOf(location)
  // Kosong: null.
  if (!raw) return null
  // Ganti dengan nama baku bila ada di peta alias; selain itu kota apa adanya.
  return CITY_NORMALIZE_MAP[raw] ?? raw
}

// Membulatkan ke bilangan bulat rupiah.
const round = (n: number) => Math.round(n)

/** null bila lowongan tidak ada atau lowongan privat milik pengguna lain. Galat DB dilempar ke pemanggil (rute menjawab 500). */
export async function salaryBenchmark(
  db: SupabaseClient,  // klien database Supabase
  jobId: string,  // id lowongan yang dibandingkan
  opts?: { userId?: string }  // opsi: id pengguna yang meminta (untuk cek akses lowongan privat)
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
  // Galat saat mengambil lowongan.
  if (jobErr) {
    // Kode 22P02 (teks bukan UUID): lowongan tidak ada, null.
    if (jobErr.code === '22P02') return null
    // Galat lain: lempar.
    throw new Error(jobErr.message)
  }
  // Lowongan tidak ada: null.
  if (!job) return null
  // Ada pengguna dan lowongan privat milik orang lain: tolak.
  if (opts?.userId !== undefined && !isJobAccessibleToUser(job, opts.userId)) {
    // Kembalikan null.
    return null
  }

  // Kata kunci judul.
  const keywords = titleKeywords(job.title)
  // Kota apa adanya.
  const city = cityOf(job.location)
  // Kota yang diseragamkan.
  const cityKey = cityAliasOf(job.location)
  // Hasil kosong (belum ada pembanding).
  const empty: SalaryBenchmark = {
    n: 0, p25: null, median: null, p75: null, currency: 'IDR', period: 'month', keywords,  // n 0 dan persentil kosong
    sufficient: false, city, same_city_n: 0, same_city_median: null,  // tidak cukup pembanding, kota, dan hitungan kota 0
  }
  // Tanpa kata kunci: hasil kosong.
  if (keywords.length === 0) return empty

  // Kolom dasar untuk pembanding.
  const basePeerCols = 'id, title, location, salary_min, salary_max, salary_currency, salary_period, external_url, platform_source'
  const queryPeers = (cols: string) =>
    db
      .from('jobs')  // tabel lowongan
      .select(cols)  // kolom yang diminta
      .eq('status', 'active')  // hanya lowongan aktif
      .gt('salary_min', 0)  // gaji minimum lebih dari 0
      .or('salary_currency.eq.IDR,salary_currency.is.null')  // mata uang IDR atau belum diisi
      .or('salary_period.eq.month,salary_period.is.null')  // periode bulanan atau belum diisi
      .or(keywords.map((k) => `title.ilike.%${k}%`).join(','))  // judul mengandung salah satu kata kunci (ilike = tanpa peduli huruf besar-kecil)
      .limit(QUERY_LIMIT)  // paling banyak 1000 baris

  // Dua jalur fallback kolom visibilitas: (a) Supabase mengembalikan { error } berisi galat kolom hilang; (b) pemanggilan melempar exception dengan galat itu.
  let peerRes: { data: any; error: any }
  // try: kolom visibilitas bisa belum ada.
  try {
    // Kueri dengan kolom visibilitas.
    peerRes = await queryPeers(`${basePeerCols}, visibility, created_by`)
    // Kolom visibilitas hilang: ulangi tanpa kolom itu.
    if (peerRes.error && isMissingVisibilityColumnError(peerRes.error)) {
      // Kueri ulang.
      peerRes = await queryPeers(basePeerCols)
    }
  } catch (err) {  // galat dilempar
    // Kolom hilang: ulangi tanpa kolom itu.
    if (isMissingVisibilityColumnError(err)) {
      // Kueri ulang.
      peerRes = await queryPeers(basePeerCols)
    } else {  // galat lain
      // Lempar.
      throw err
    }
  }
  // Hasil kueri.
  const { data: rawPeers, error } = peerRes
  // Galat database: lempar.
  if (error) throw new Error(error.message)
  // Buang lowongan privat yang tak boleh dilihat pengguna.
  const data = (rawPeers ?? []).filter((r: any) => isJobAccessibleToUser(r, opts?.userId))

  // Kandidat pembanding: mid (titik tengah gaji), hits (jumlah kata kunci yang cocok di judul), cityKey (kota seragam).
  type Cand = { mid: number; hits: number; cityKey: string | null }
  // Daftar kandidat.
  const cands: Cand[] = []
  // Telusuri tiap lowongan pembanding.
  for (const r of (data ?? []) as any[]) {
    // Lewati lowongan itu sendiri.
    if (r.id === jobId) continue
    // Hanya lowongan nyata. Baris seed UAT tidak punya external_url, gajinya bulat (5–20 jt), dan periodenya
    // 'monthly'; satu baris uji memakai platform httpbin (cek database 20 November 2026). Data itu tidak boleh
    // menjadi pembanding gaji.
    if (typeof r.external_url !== 'string' || !r.external_url.startsWith('https://')) continue
    // Lewati sumber uji (httpbin).
    if (String(r.platform_source ?? '').toLowerCase() === 'httpbin') continue
    // Pengaman kedua di sisi aplikasi: filter DB bisa saja tidak ketat (mata uang/periode kosong dianggap rupiah/bulan).
    if (r.salary_currency != null && String(r.salary_currency).toUpperCase() !== 'IDR') continue
    // Periode selain bulanan: lewati.
    if (r.salary_period != null && r.salary_period !== 'month') continue
    // Titik tengah gaji.
    const mid = midpoint(r)
    // Tidak positif: lewati.
    if (!(mid > 0)) continue
    // Judul huruf kecil.
    const t = String(r.title ?? '').toLowerCase()
    // Jumlah kata kunci yang ada di judul.
    const hits = keywords.filter((k) => t.includes(k)).length
    // Tanpa kata kunci cocok: lewati.
    if (hits === 0) continue
    // Simpan kandidat.
    cands.push({ mid, hits, cityKey: cityAliasOf(r.location) })
  }

  // Kandidat kuat: cocok dua kata kunci atau lebih.
  const strong = cands.filter((c) => c.hits >= 2)
  // Pakai yang kuat bila cukup (minimal 5); selain itu semua kandidat.
  const used = strong.length >= MIN_SAMPLE ? strong : cands
  // Urutkan titik tengah dari kecil ke besar.
  const sorted = used.map((c) => c.mid).sort((a, b) => a - b)
  // Titik tengah pembanding di kota yang sama.
  const local = used.filter((c) => cityKey !== null && c.cityKey === cityKey).map((c) => c.mid).sort((a, b) => a - b)

  // Spread `...empty` menyalin semua properti hasil kosong lalu ditimpa nilai yang dihitung (n, p25, median, p75, sufficient, same_city_*).
  return {
    // Salin hasil kosong lalu isi.
    ...empty,
    n: sorted.length,  // jumlah pembanding
    p25: sorted.length ? round(percentile(sorted, 0.25)) : null,  // persentil ke-25
    median: sorted.length ? round(percentile(sorted, 0.5)) : null,  // median
    p75: sorted.length ? round(percentile(sorted, 0.75)) : null,  // persentil ke-75
    sufficient: sorted.length >= MIN_SAMPLE,  // cukup bila jumlah pembanding minimal 5
    same_city_n: local.length,  // jumlah pembanding sekota
    same_city_median: local.length ? round(percentile(local, 0.5)) : null,  // median pembanding sekota
  }
}
