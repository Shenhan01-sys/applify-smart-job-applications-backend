/*
 * =====================================================================================================
 * services/salary.ts  |  PARSING DAN NORMALISASI GAJI
 * =====================================================================================================
 *
 * PERAN FILE
 *   Portal menulis gaji dengan banyak bentuk: teks bebas ("Rp 9.000.000 - Rp 13.000.000 per month", "Rp 5jt - 7jt",
 *   "$80,000 - $100,000 per year") atau angka terstruktur (Glints, Dealls). File ini mengubah semuanya ke satu bentuk
 *   { min, max, currency, period } dan menolak (null) yang tidak bisa dibaca dengan yakin, tanpa menebak. Juga menyiapkan nilai
 *   untuk kolom jobs.salary_min/max yang bertipe bilangan bulat. Seluruh fungsinya murni (tanpa I/O).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipakai oleh services/job-ingest.service.ts (menyimpan hasil pencarian ke tabel jobs; rute POST /api/automation/search) dan
 *   services/job-detail.service.ts (melengkapi detail lowongan; rute POST /api/jobs/:id/enrich), serta klien portal di
 *   mcp/jobstreet, mcp/glints, mcp/dealls. Hasilnya dipakai pembanding gaji (services/salary-benchmark.service.ts,
 *   GET /api/jobs/:id/salary-benchmark). Tes: tests/salary.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip accessor/mutator Eloquent atau Value Object "Money" yang memvalidasi dan menormalkan masukan sebelum disimpan.
 *
 * DAFTAR ISI
 *   ParsedSalary, INT32_MAX, PERIODS          tipe dan konstanta
 *   detectCurrency(), detectPeriod()          mengenali mata uang dan periode dari teks
 *   parseNumberToken(), MULTIPLIERS, extractAmounts()   membaca angka dan pengali (jt, juta, rb, k)
 *   round2(), withinBounds(), defaultPeriod()    pembulatan, batas kewajaran, periode bawaan
 *   sanitizeSalary()          merapikan gaji terstruktur
 *   periodFromMode()          memetakan mode API ("MONTH") ke SalaryPeriod
 *   parseSalaryLabel()        fungsi utama untuk teks bebas
 *   salaryFields(), salaryOfPosting(), toDbSalary()   adaptasi ke JobPosting dan kolom database
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana "9.000.000" dan "6,5" dibedakan (titik/koma ribuan vs desimal)?
 *   J: parseNumberToken: bila semua kelompok setelah pemisah pertama tepat 3 digit ("9.000.000", "80,000"), itu pemisah ribuan.
 *      Selain itu pemisah TERAKHIR adalah desimal ("6,5", "25.50").
 *   T: Mengapa gaji yang tidak wajar dibuang, bukan disimpan?
 *   J: withinBounds menolak angka di luar batas kewajaran (mungkin nomor telepon, tahun, atau "13th month"); gaji salah lebih
 *      berbahaya daripada gaji kosong karena dipakai pembanding gaji. Rasio max/min > 50 juga ditolak.
 *   T: Apa yang terjadi bila teks tidak menyebut mata uang?
 *   J: Ditolak (null), kecuali memakai pengali Indonesia (jt, juta, rb, ribu) yang dianggap rupiah.
 */
// SalaryPeriod = tipe literal 'month' | 'year' | 'hour' | 'day' | 'week'. `import type` = hanya tipe, hilang saat kompilasi.
import type { SalaryPeriod } from '../mcp/shared/types.js'

/**
 * Parsing dan normalisasi gaji. Murni (tanpa I/O).
 *
 * Portal menulis gaji sebagai teks bebas ("Rp 9.000.000 – Rp 13.000.000 per month", "Rp 5jt - 7jt",
 * "$80,000 – $100,000 per year") atau angka terstruktur (Glints, Dealls). Modul ini mengubah keduanya menjadi
 * bentuk yang sama: { min, max, currency, period }. Teks yang tidak bisa dibaca dengan yakin menghasilkan null,
 * tidak ditebak. Kolom `jobs.salary_min/max` bertipe bilangan bulat, jadi `toDbSalary` membulatkan dan menjepit
 * nilai ke rentang int32.
 */

// Ekspor ulang tipe supaya modul lain cukup mengimpor dari salary.ts.
export type { SalaryPeriod }

// Hasil penguraian gaji.
export interface ParsedSalary {
  min: number  // batas bawah
  max: number  // batas atas
  currency: string  // kode mata uang ISO
  period: SalaryPeriod  // periode gaji
}

// Batas atas bilangan bulat 32-bit bertanda (2^31 - 1): kolom lama jobs.salary_min/max bertipe integer sehingga nilai dijepit ke sini oleh toDbSalary.
const INT32_MAX = 2147483647

// Daftar periode yang sah; dipakai `PERIODS.includes(...)` di sanitizeSalary untuk memvalidasi periode dari luar.
const PERIODS: SalaryPeriod[] = ['month', 'year', 'hour', 'day', 'week']

/** Kode mata uang yang dikenali dari simbol atau singkatan di teks. */
// Mengenali mata uang dari teks (sudah huruf kecil). Urutan pemeriksaan penting (yang spesifik dulu, "$" polos terakhir):
//   IDR: "rp" yang tidak menempel huruf lain (`(?:^|[^a-z])rp(?![a-z])`), "idr", atau "rupiah"
//   USD: "usd" atau "us$"; SGD: "sgd" atau "s$"; AUD: "aud" atau "a$"; MYR: "myr" atau "rm" yang diikuti angka (`(?=\s*\d)` = lookahead)
//   "$" polos -> USD; EUR: "eur" atau simbol euro; GBP: "gbp" atau simbol pound; selain itu null.
// `\b` = batas kata. Kalau diubah: memindahkan cek "$" polos ke atas membuat "S$" dan "A$" terbaca USD.
function detectCurrency(s: string): string | null {
  if (/(?:^|[^a-z])rp(?![a-z])|\bidr\b|rupiah/.test(s)) return 'IDR'  // Rp, IDR, atau rupiah
  if (/\busd\b|us\$/.test(s)) return 'USD'  // USD atau US$
  if (/\bsgd\b|(?:^|[^a-z])s\$/.test(s)) return 'SGD'  // SGD atau S$
  if (/\baud\b|(?:^|[^a-z])a\$/.test(s)) return 'AUD'  // AUD atau A$
  if (/\bmyr\b|(?:^|[^a-z])rm(?=\s*\d)/.test(s)) return 'MYR'  // MYR atau RM
  if (s.includes('$')) return 'USD'  // tanda $ saja dianggap USD
  if (/\beur\b|€/.test(s)) return 'EUR'  // EUR atau euro
  if (/\bgbp\b|£/.test(s)) return 'GBP'  // GBP atau pound
  // Tidak dikenali: null.
  return null
}

/** Periode gaji dari teks ("per month", "/ bulan", "monthly", "per jam" ...); null bila tidak disebut. */
// Mengenali periode gaji. Urutan: jam -> hari -> minggu -> tahun -> bulan. Tiap pola menerima "per X", "/ X", kata sifat ("hourly", "daily",
// "weekly", "yearly", "annually", "monthly") dan padanan Indonesia (per jam, harian, mingguan, tahunan, bulanan). `\s*` = spasi opsional,
// `(?:a|b)` = salah satu. Tahun juga mengenali "p.a." (`\bp\.a\.?(?![a-z])`). Tidak ada yang cocok -> null (diurus defaultPeriod).
function detectPeriod(s: string): SalaryPeriod | null {
  if (/per\s*(?:hour|jam)\b|\/\s*(?:hour|hr|jam)\b|\bhourly\b|\bper\s*jam\b/.test(s)) return 'hour'  // per jam
  if (/per\s*(?:day|hari)\b|\/\s*(?:day|hari)\b|\bdaily\b|\bharian\b/.test(s)) return 'day'  // per hari
  if (/per\s*(?:week|minggu)\b|\/\s*(?:week|wk|minggu)\b|\bweekly\b|\bmingguan\b/.test(s)) return 'week'  // per minggu
  if (/per\s*(?:year|annum|tahun)\b|\/\s*(?:year|yr|tahun|thn)\b|\byearly\b|\bannual(?:ly)?\b|\btahunan\b|\bp\.a\.?(?![a-z])/.test(s)) return 'year'  // per tahun
  if (/per\s*(?:month|bulan)\b|\/\s*(?:month|mo|bln|bulan)\b|\bmonthly\b|\bbulanan\b/.test(s)) return 'month'  // per bulan
  // Tidak dikenali: null.
  return null
}

/** Ubah token angka ("9.000.000", "6,5", "80,000", "25.50") menjadi bilangan. null bila tidak masuk akal. */
// Langkah: (1) token harus berbentuk angka dengan pemisah titik/koma (`^\d+(?:[.,]\d+)*$`), kalau tidak null; (2) bila berbentuk kelompok ribuan
// (`^\d{1,3}(?:[.,]\d{3})+$`: 1-3 digit lalu satu atau lebih kelompok 3 digit) -> buang semua pemisah, jadi bilangan bulat; (3) tanpa pemisah ->
// langsung Number; (4) selain itu pemisah TERAKHIR (titik atau koma, diambil yang paling kanan) adalah desimal, pemisah sebelumnya dibuang.
// Contoh: "9.000.000" -> 9000000; "80,000" -> 80000; "6,5" -> 6.5; "25.50" -> 25.5; "1.234,5" -> 1234.5.
function parseNumberToken(tok: string): number | null {
  // Bukan angka dengan pemisah: null.
  if (!/^\d+(?:[.,]\d+)*$/.test(tok)) return null
  // Kelompok ribuan: tiap kelompok setelah pemisah pertama tepat 3 digit ("9.000.000", "80,000").
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(tok)) return Number(tok.replace(/[.,]/g, ''))
  // Posisi pemisah terakhir (titik atau koma).
  const last = Math.max(tok.lastIndexOf('.'), tok.lastIndexOf(','))
  // Tanpa pemisah: angka biasa.
  if (last < 0) return Number(tok)
  // Selain itu pemisah terakhir adalah desimal ("6,5", "25.50", "1.234,5").
  const n = Number(`${tok.slice(0, last).replace(/[.,]/g, '')}.${tok.slice(last + 1)}`)
  // Pemisah terakhir dianggap desimal; pemisah ribuan lain dibuang. Hasil harus angka hingga.
  return Number.isFinite(n) ? n : null
}

// Tabel pengali kata: juta/jt/million = 1.000.000 (1e6); ribu/rb/thousand/k = 1.000 (1e3). `Record<string, number>` = objek kunci teks, nilai angka.
const MULTIPLIERS: Record<string, number> = {
  juta: 1e6, jt: 1e6, million: 1e6,  // juta, jt, million = 1.000.000
  ribu: 1e3, rb: 1e3, thousand: 1e3, k: 1e3,  // ribu, rb, thousand, k = 1.000
}

// Satu angka gaji hasil ekstraksi: value (sudah dikali pengali) dan multiplied (apakah memakai pengali; dipakai parseSalaryLabel untuk "5 - 7 jt").
interface Amount { value: number; multiplied: boolean }

/** Ambil angka gaji berurutan dari teks, lengkap dengan pengali (jt, juta, rb, k, million). */
// Mengambil angka gaji berurutan dari teks. Regex `/(\d+(?:[.,]\d+)*)\s*(?:(juta|jt|million|ribu|rb|thousand|k)(?![a-z]))?(?!\d|[.,]\d)(?!(?:st|nd|rd|th)\b)/g`:
//   `(\d+(?:[.,]\d+)*)`         grup 1 = angka dengan pemisah ribuan/desimal
//   `\s*`                        spasi opsional
//   `(?:(juta|jt|...|k)(?![a-z]))?` grup 2 = pengali opsional, tidak boleh diikuti huruf (agar "k" bukan awal kata seperti "kerja")
//   `(?!\d|[.,]\d)`              lookahead negatif: angka tidak boleh terpotong (masih ada digit atau pemisah+digit di belakangnya)
//   `(?!(?:st|nd|rd|th)\b)`      lookahead negatif: buang ordinal ("13th month")
// Loop `while ((m = re.exec(s)) !== null)`: exec dengan flag g mengembalikan kecocokan berikutnya sampai habis (null). Tiap angka dibaca
// parseNumberToken dan dikali pengali (1 bila tidak ada). Angka yang tidak masuk akal dilewati.
function extractAmounts(s: string): Amount[] {
  // Daftar hasil.
  const out: Amount[] = []
  // Angka yang diikuti huruf ("13th month") atau angka lain dibuang; pengali hanya dari daftar di atas.
  const re = /(\d+(?:[.,]\d+)*)\s*(?:(juta|jt|million|ribu|rb|thousand|k)(?![a-z]))?(?!\d|[.,]\d)(?!(?:st|nd|rd|th)\b)/g
  // Hasil pencocokan.
  let m: RegExpExecArray | null
  // Telusuri setiap angka yang ditemukan.
  while ((m = re.exec(s)) !== null) {
    // Nilai angka dasar.
    const base = parseNumberToken(m[1])
    // Bukan angka valid: lewati.
    if (base === null) continue
    // Pengali dari satuan (juta, ribu, dan sejenisnya), atau 1.
    const mult = m[2] ? MULTIPLIERS[m[2]] : 1
    // Simpan nilai dan penanda apakah memakai satuan.
    out.push({ value: base * mult, multiplied: Boolean(m[2]) })
  }
  // Kembalikan semua angka.
  return out
}

// Membulatkan ke dua desimal (`Math.round(n * 100) / 100`).
const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * Batas kewajaran per mata uang dan periode. Di luar batas, nilai dianggap salah baca (nomor telepon, tahun,
 * "13th month") dan seluruh gaji dibuang.
 */
// (Penjelasan tambahan) Batas kewajaran: nilai harus terbatas dan > 0. IDR: 1.000 sampai 5 miliar; per bulan 100 ribu sampai 1 miliar;
// per tahun minimal 1 juta. Mata uang lain: 1 sampai 50 juta; per bulan 100 sampai 1 juta. Periode lain (jam/hari/minggu) hanya dibatasi rentang umum.
// Kalau diubah: melonggarkan batas membuat angka salah baca (nomor telepon) lolos jadi gaji.
function withinBounds(value: number, currency: string, period: SalaryPeriod): boolean {
  // Tidak positif atau tidak hingga: tidak sah.
  if (!Number.isFinite(value) || value <= 0) return false
  // Rupiah:
  if (currency === 'IDR') {
    // di luar 1.000 sampai 5 miliar: tidak sah.
    if (value < 1_000 || value > 5e9) return false
    // Bulanan: 100 ribu sampai 1 miliar.
    if (period === 'month') return value >= 100_000 && value <= 1e9
    // Tahunan: minimal 1 juta.
    if (period === 'year') return value >= 1_000_000
    // Lainnya: sah.
    return true
  }
  // Mata uang lain: di luar 1 sampai 50 juta tidak sah.
  if (value < 1 || value > 5e7) return false
  // Bulanan: 100 sampai 1 juta.
  if (period === 'month') return value >= 100 && value <= 1e6
  // Lainnya: sah.
  return true
}

/** Periode bawaan bila teks tidak menyebutnya: rupiah per bulan; mata uang lain ditebak dari besarnya angka. */
// Tebakan periode saat teks tidak menyebutnya: IDR -> bulan; mata uang lain dari besarnya angka max: >= 10.000 -> tahun, < 500 -> jam, selain itu bulan.
function defaultPeriod(currency: string, max: number): SalaryPeriod {
  // Rupiah: bulanan.
  if (currency === 'IDR') return 'month'
  // Mata uang lain, nilai maksimum minimal 10.000: tahunan.
  if (max >= 10_000) return 'year'
  // Di bawah 500: per jam.
  if (max < 500) return 'hour'
  // Selain itu: bulanan.
  return 'month'
}

/**
 * Rapikan gaji terstruktur: tukar bila min > max, isi sisi yang kosong dengan sisi lainnya, tolak nilai yang tidak
 * wajar. Dipakai juga untuk data dari API (Glints, Dealls, JSON-LD) selain hasil parseSalaryLabel.
 */
// Langkah kerja: (1) `num` mengubah nilai ke angka (angka apa adanya, teks tidak kosong lewat Number, selain itu NaN); (2) min/max <= 0 dianggap
// "tidak diisi" (NaN) karena API portal memakai 0 untuk kosong; (3) keduanya kosong -> null; satu kosong -> disalin dari yang lain; (4) bila min > max,
// tukar lewat destructuring `[min, max] = [max, min]`; (5) bulatkan 2 desimal; (6) mata uang 3 huruf, huruf besar, bawaan 'IDR'; (7) periode valid
// atau defaultPeriod; (8) tolak bila di luar batas (withinBounds) atau max/min > 50 (rentang tidak masuk akal).
// Kalau diubah: bila batas rasio 50 dihapus, rentang "1 - 1000 juta" lolos dan merusak persentil pembanding gaji.
export function sanitizeSalary(input: {
  min?: unknown  // batas bawah mentah
  max?: unknown  // batas atas mentah
  currency?: unknown  // mata uang mentah
  period?: unknown  // periode mentah
}): ParsedSalary | null {
  // Ubah ke angka (teks angka diterima; selain itu NaN).
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN)
  // Batas bawah.
  let min = num(input.min)
  // Batas atas.
  let max = num(input.max)
  // Nol atau negatif berarti "tidak diisi" pada API portal, bukan gaji nol.
  if (!(min > 0)) min = NaN
  // Batas atas tidak positif: NaN.
  if (!(max > 0)) max = NaN
  // Keduanya tidak valid: null.
  if (!Number.isFinite(min) && !Number.isFinite(max)) return null
  // Hanya batas atas: batas bawah = batas atas.
  if (!Number.isFinite(min)) min = max
  // Hanya batas bawah: batas atas = batas bawah.
  if (!Number.isFinite(max)) max = min
  // Tukar bila terbalik.
  if (min > max) [min, max] = [max, min]
  // Bulatkan dua desimal.
  min = round2(min)
  // Bulatkan dua desimal.
  max = round2(max)
  // Mata uang: tiga huruf bila valid; selain itu IDR.
  const currency = typeof input.currency === 'string' && /^[A-Za-z]{3}$/.test(input.currency.trim())
    ? input.currency.trim().toUpperCase()  // huruf besar
    : 'IDR'  // bawaan rupiah
  // Periode: dari daftar yang sah; selain itu tebakan menurut mata uang dan besar angka.
  const period: SalaryPeriod = PERIODS.includes(input.period as SalaryPeriod)
    ? (input.period as SalaryPeriod)  // periode yang diberikan
    : defaultPeriod(currency, max)  // tebakan
  // Di luar batas wajar: null.
  if (!withinBounds(min, currency, period) || !withinBounds(max, currency, period)) return null
  // Rasio maksimum terhadap minimum lebih dari 50: dianggap salah baca, null.
  if (min > 0 && max / min > 50) return null
  // Kembalikan gaji yang sudah bersih.
  return { min, max, currency, period }
}

/** Padankan mode gaji dari API ("MONTH", "monthly", "YEAR", "HOUR", "per day") ke SalaryPeriod. */
// Memetakan teks mode dari API ("MONTH", "monthly", "per day") ke SalaryPeriod lewat pencarian kata kunci (hour/jam, day/hari/daily, week/minggu, year/annu/tahun, month/bulan); kosong atau tidak dikenal -> null.
export function periodFromMode(mode: unknown): SalaryPeriod | null {
  // Mode gaji sebagai teks huruf kecil.
  const t = String(mode ?? '').toLowerCase()
  // Kosong: null.
  if (!t) return null
  if (/hour|jam/.test(t)) return 'hour'  // jam
  if (/day|hari|daily/.test(t)) return 'day'  // hari
  if (/week|minggu/.test(t)) return 'week'  // minggu
  if (/year|annu|tahun/.test(t)) return 'year'  // tahun
  if (/month|bulan/.test(t)) return 'month'  // bulan
  // Tidak dikenali: null.
  return null
}

/**
 * Baca teks gaji bebas. Contoh yang dikenali:
 *  "Rp 9.000.000 – Rp 13.000.000 per month", "Rp 5.000.000 per month" (satu angka: min = max),
 *  "Rp 5jt - 7jt", "Rp 6,5 jt", "IDR 8.000.000 - 12.000.000 / monthly", "$80,000 – $100,000 per year".
 * Tanpa penanda mata uang (Rp, IDR, $, ...) teks ditolak, kecuali memakai pengali Indonesia (jt, juta, rb, ribu)
 * yang berarti rupiah. Kosong, tanpa angka, atau angka tidak wajar menghasilkan null.
 */
// Langkah kerja: (1) selain string -> null; (2) bersihkan: spasi khusus (tak terputus, tipis, dsb. di dalam kurung siku) jadi spasi biasa, variasi tanda
// hubung/minus ("‒ – — −") jadi "-", huruf kecil, trim; kosong atau > 200 karakter -> null; (3) ekstrak angka, maksimal dua yang dipakai; (4) "5 - 7 jt":
// bila angka pertama kecil (< 1000) tanpa pengali dan angka kedua memakai pengali, pengali kedua dipakai juga untuk yang pertama; (5) mata uang:
// detectCurrency, atau bila tidak ada, hanya bila ada pengali Indonesia (juta/jt/ribu/rb) -> IDR, kalau tidak null; (6) min/max = terkecil/terbesar
// (`Math.min(...values)` spread array), periode dari detectPeriod, lalu sanitizeSalary memutuskan akhirnya.
export function parseSalaryLabel(label: unknown): ParsedSalary | null {
  // Bukan teks: null.
  if (typeof label !== 'string') return null
  // Normalisasi label.
  const s = label
    .replace(/[   ]/g, ' ')  // spasi khusus menjadi spasi biasa
    .replace(/[‒–—−]/g, '-')  // aneka tanda hubung menjadi "-"
    .toLowerCase()  // huruf kecil
    .trim()  // buang spasi pinggir
  // Kosong atau lebih dari 200 karakter: null.
  if (!s || s.length > 200) return null

  // Ekstrak semua angka.
  let amounts = extractAmounts(s)
  // Tidak ada angka: null.
  if (amounts.length === 0) return null
  // Ambil paling banyak dua angka (batas bawah dan atas).
  if (amounts.length > 2) amounts = amounts.slice(0, 2)

  // "5 - 7 jt": pengali di angka kedua berlaku juga untuk angka pertama yang kecil.
  if (amounts.length === 2 && !amounts[0].multiplied && amounts[1].multiplied && amounts[0].value < 1000) {
    // Pasangan seperti "5 - 10 juta": angka pertama tanpa satuan ikut satuan angka kedua.
    const factor = amounts[1].value >= 1e6 ? 1e6 : 1e3
    // Pengali: juta bila angka kedua minimal 1 juta; selain itu ribu.
    amounts[0] = { value: amounts[0].value * factor, multiplied: true }
  }

  // Mata uang dari teks.
  let currency = detectCurrency(s)
  // Tidak terdeteksi:
  if (!currency) {
    // tanpa satuan rupiah (juta atau ribu) berarti bukan gaji: null.
    if (!/\b(?:juta|jt|ribu|rb)\b|\d\s*(?:juta|jt|ribu|rb)(?![a-z])/.test(s)) return null
    // Anggap rupiah.
    currency = 'IDR'
  }

  // Nilai angka.
  const values = amounts.map((a) => a.value)
  // Periode dari teks (opsional).
  const period = detectPeriod(s) ?? undefined
  // Rapikan: batas bawah = minimum, batas atas = maksimum.
  return sanitizeSalary({ min: Math.min(...values), max: Math.max(...values), currency, period })
}

/** Bidang JobPosting dari gaji terstruktur; objek kosong bila gaji null (aman di-spread). */
// Mengubah ParsedSalary ke empat bidang JobPosting (salary_min, salary_max, salary_currency, salary_period). Gaji null -> objek kosong `{}`, aman di-spread (`...salaryFields(x)`).
export function salaryFields(sal: ParsedSalary | null | undefined): {
  salary_min?: number  // batas bawah
  salary_max?: number  // batas atas
  salary_currency?: string  // mata uang
  salary_period?: SalaryPeriod  // periode
} {
  // Tanpa gaji: objek kosong.
  if (!sal) return {}
  // Petakan ke nama kolom database.
  return { salary_min: sal.min, salary_max: sal.max, salary_currency: sal.currency, salary_period: sal.period }
}

/** Gaji terstruktur dari bidang JobPosting (salary_min/max/currency/period), atau dari salary_range bila itu saja. */
// Prioritas: bidang terstruktur (salary_min/max) dirapikan lewat sanitizeSalary; bila kosong atau ditolak, jatuh ke teks salary_range (parseSalaryLabel).
// `!= null` (longgar) benar untuk null dan undefined sekaligus.
export function salaryOfPosting(job: {
  salary_min?: number  // batas bawah
  salary_max?: number  // batas atas
  salary_currency?: string  // mata uang
  salary_period?: string  // periode
  salary_range?: string  // label teks bebas
}): ParsedSalary | null {
  // Ada angka gaji terstruktur:
  if (job.salary_min != null || job.salary_max != null) {
    // rapikan.
    const s = sanitizeSalary({ min: job.salary_min, max: job.salary_max, currency: job.salary_currency, period: job.salary_period })
    // Lolos: pakai itu.
    if (s) return s
  }
  // Selain itu: urai label teks.
  return parseSalaryLabel(job.salary_range)
}

/** Nilai untuk kolom jobs.salary_*: bilangan bulat dijepit ke int32 (kolom lama bertipe integer). */
// Menyiapkan nilai kolom: `clamp` membulatkan (`Math.round`) lalu menjepit ke 0..INT32_MAX (`Math.min(INT32_MAX, Math.max(0, ...))`). Mata uang dan periode apa adanya.
// Kalau diubah: tanpa penjepit, nilai besar bisa melampaui integer 32-bit dan penyimpanan ke kolom lama gagal.
export function toDbSalary(sal: ParsedSalary): {
  salary_min: number  // batas bawah (bulat)
  salary_max: number  // batas atas (bulat)
  salary_currency: string  // mata uang
  salary_period: SalaryPeriod  // periode
} {
  // Jepit ke rentang bilangan bulat 32-bit (kolom database).
  const clamp = (n: number) => Math.min(INT32_MAX, Math.max(0, Math.round(n)))
  // Kembalikan objek kolom.
  return {
    salary_min: clamp(sal.min),  // batas bawah
    salary_max: clamp(sal.max),  // batas atas
    salary_currency: sal.currency,  // mata uang
    salary_period: sal.period,  // periode
  }
}
