/*
 * =====================================================================================================
 * services/job-safety.service.ts  |  DETEKTOR INDIKASI PENIPUAN DAN LOWONGAN LAMA (anti-scam)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Memeriksa teks sebuah lowongan lalu menghasilkan laporan keselamatan: tingkat risiko (low / caution / high),
 *   daftar penanda (flags) beserta alasannya, dan keterangan umur lowongan (fresh / stale / unknown).
 *   Semuanya deterministik: hanya regex dan aturan sederhana, tanpa AI, tanpa memanggil jaringan, tanpa
 *   menulis ke database. Jadi hasilnya selalu sama untuk masukan yang sama dan mudah diuji.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/off-portal-ingest.service.ts (fungsi buildJob) setiap kali pengguna menempel teks atau
 *   tautan lowongan dari luar portal. Rute yang memicunya: POST /api/jobs/off-portal/parse di
 *   api/routes/jobs.ts (prefix /api/jobs). Laporannya ikut dikirim ke frontend (lib/jobSafety.ts dan JobCard)
 *   sebagai peringatan sebelum pengguna melamar. File ini memanggil services/apply-channel.ts
 *   (extractApplyEmail, extractUrlsFromText) untuk menarik email dan tautan dari deskripsi.
 *   Tes: tests/job-safety.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip satu class Rule / Validator kustom yang hanya berisi aturan bisnis murni (tanpa Eloquent, tanpa
 *   HTTP), dipanggil dari Service lain lalu hasilnya diteruskan ke Resource/JSON.
 *
 * DAFTAR ISI
 *   SafetyRiskLevel, SafetyFlagCode, JobSafetyFlag, JobFreshnessInfo, JobSafetyReport, JobSafetyInput   tipe data
 *   STALE_POSTING_DAYS            batas umur lowongan dianggap lama (30 hari)
 *   FREEMAIL_DOMAINS              daftar domain email gratis
 *   SHORTLINK_OR_MESSAGING_HOSTS  daftar host tautan pendek dan chat
 *   FEE_INDICATOR_RE, FEE_DISCLAIMER_RE, MLM_OR_UNREALISTIC_RE   tiga regex pola penipuan
 *   hasFeeRisk()                  cek pungutan biaya per klausa
 *   hostOf()                      ambil hostname dari URL
 *   assessJobFreshness()          hitung umur lowongan
 *   assessJobSafety()             fungsi utama: menggabungkan semua pemeriksaan jadi satu laporan
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa tidak memakai AI untuk mendeteksi penipuan?
 *   J: Aturan regex bersifat deterministik, gratis, cepat, dan bisa diuji persis. Kelemahannya: hanya menangkap
 *      pola yang sudah ditulis, jadi laporan ini bersifat peringatan, bukan vonis.
 *   T: Bagaimana kalimat "tidak dipungut biaya" tidak memicu peringatan palsu?
 *   J: hasFeeRisk memeriksa per klausa (dipecah di titik, tanda seru/tanya, titik koma, dan baris baru).
 *      Klausa yang cocok pola biaya TAPI juga cocok pola sanggahan (FEE_DISCLAIMER_RE) dilewati.
 *   T: Email Gmail dianggap bahaya?
 *   J: Tidak. Domain email gratis hanya menghasilkan flag `caution` (waspada), bukan `high`, karena UMKM atau
 *      startup lokal memang sering memakai Gmail.
 *   T: Kalau regex FEE_INDICATOR_RE dihapus, apa yang terjadi?
 *   J: hasFeeRisk selalu false, jadi flag `fee_requested` tidak pernah muncul dan lowongan berbiaya tidak
 *      lagi ditandai `high`.
 */
// extractApplyEmail = ambil satu alamat email lamaran dari deskripsi (mengabaikan email umum seperti noreply).
// extractUrlsFromText = ambil semua URL http(s) dari teks, sudah dibersihkan. Keduanya dari services/apply-channel.ts.
import { extractApplyEmail, extractUrlsFromText } from './apply-channel.js'

/**
 * Detektor indikasi penipuan (anti-scam), email gratis, tautan pendek, dan umur lowongan (ghost job)
 * yang sepenuhnya deterministik tanpa membutuhkan migrasi database (47.3 P1-05, P2-05).
 *
 * Prinsip:
 *   - Indikasi pungutan biaya mengecualikan kalimat sanggahan resmi ("tidak dipungut biaya", "gratis",
 *     "waspada penipuan") per klausa agar tidak memicu peringatan palsu pada lowongan sah Indonesia.
 *   - Domain email gratis (Gmail/Yahoo/Outlook) hanya menghasilkan peringatan tingkat `caution` (bukan blokir),
 *     karena UMKM/startup lokal kadang memang memakai Gmail.
 */

// Tipe literal gabungan (union) TypeScript: nilai hanya boleh salah satu dari tiga string ini. Analogi: enum di PHP 8.1.
// Tingkat risiko keseluruhan sebuah lowongan; dipakai frontend untuk memilih warna/pesan peringatan.
export type SafetyRiskLevel = 'low' | 'caution' | 'high'
// Kode penanda (flag) yang bisa muncul. Tiap kode punya satu pemeriksaan di assessJobSafety:
//   fee_requested          teks menyebut pungutan biaya
//   mlm_or_unrealistic     pola MLM atau janji penghasilan tidak wajar
//   freemail_recruiter     email lamaran memakai domain gratis
//   shortlink_or_messaging tautan pendek atau tautan chat langsung
//   stale_posting          lowongan tayang lebih dari STALE_POSTING_DAYS hari
//   missing_posted_date    tanggal tayang tidak ada atau tidak terbaca
export type SafetyFlagCode =
  | 'fee_requested'  // biaya diminta dari pelamar
  | 'mlm_or_unrealistic'  // pola MLM atau penghasilan tidak wajar
  | 'freemail_recruiter'  // email rekruter domain gratis
  | 'shortlink_or_messaging'  // tautan pendek atau chat langsung
  | 'stale_posting'  // lowongan terlalu lama
  | 'missing_posted_date'  // kode: tanggal terbit tidak tercantum

// Satu penanda dalam laporan: code (mesin), severity (tingkat), label (judul singkat untuk UI), detail (penjelasan).
// severity 'info' tidak menaikkan riskLevel; 'caution' menjadi riskLevel caution; 'high' menjadi riskLevel high.
export interface JobSafetyFlag {
  code: SafetyFlagCode  // kode mesin
  severity: 'caution' | 'high' | 'info'  // tingkat keparahan
  label: string  // label singkat
  detail: string  // penjelasan
}

// Keterangan umur lowongan. ageDays = null bila tanggal tidak diketahui; label = teks untuk UI (null bila lowongan masih segar).
export interface JobFreshnessInfo {
  status: 'fresh' | 'stale' | 'unknown'  // fresh, stale, atau unknown
  ageDays: number | null  // umur dalam hari (null bila tak diketahui)
  label: string | null  // teks keterangan (null bila masih baru)
}

// Hasil akhir assessJobSafety: tingkat risiko + daftar flag + informasi umur lowongan.
export interface JobSafetyReport {
  riskLevel: SafetyRiskLevel  // tingkat risiko
  flags: JobSafetyFlag[]  // daftar penanda
  freshness: JobFreshnessInfo  // info umur lowongan
}

// Masukan assessJobSafety. Semua bidang opsional dan boleh null karena sumber lowongan tidak selalu lengkap.
// `?:` = properti boleh tidak ada; `| null` = boleh bernilai null. Semuanya dibaca lewat String(x ?? '') agar aman.
export interface JobSafetyInput {
  title?: string | null  // judul
  company?: string | null  // perusahaan
  description?: string | null  // deskripsi
  external_url?: string | null  // URL eksternal
  url?: string | null  // URL
  apply_url?: string | null  // URL lamar
  apply_email?: string | null  // email lamar
  posted_at?: string | null  // tanggal tayang
}

/**
 * Batas umur (hari) sebelum lowongan dianggap "lama" dan muncul peringatan stale_posting.
 * Dipakai di assessJobFreshness (perbandingan `ageDays > STALE_POSTING_DAYS`, jadi tepat 30 hari masih segar).
 * Kalau diubah: angka lebih kecil membuat lebih banyak lowongan ditandai lama. Teks detail di assessJobSafety
 * ("lebih dari 30 hari") ditulis tetap, jadi harus ikut disesuaikan agar tidak menyesatkan.
 */
export const STALE_POSTING_DAYS = 30

// Set = kumpulan nilai unik dengan pencarian cepat (.has). Isinya domain email gratis yang sering dipakai penipu
// maupun UMKM sah; hanya memicu flag `caution`, tidak pernah `high`.
const FREEMAIL_DOMAINS = new Set([
  'gmail.com',  // Gmail
  'googlemail.com',  // Googlemail
  'yahoo.com',  // Yahoo
  'yahoo.co.id',  // Yahoo Indonesia
  'ymail.com',  // Ymail
  'hotmail.com',  // Hotmail
  'outlook.com',  // Outlook
  'live.com',  // Live
  'rocketmail.com',  // Rocketmail
])

// Host layanan tautan pendek (bit.ly, tinyurl, s.id, ...) dan tautan chat langsung (wa.me, t.me, ...). Tautan pendek
// menyembunyikan tujuan sebenarnya, tautan chat meminta pelamar mengirim data lewat obrolan; keduanya memicu `caution`.
const SHORTLINK_OR_MESSAGING_HOSTS = new Set([
  'bit.ly',  // bit.ly
  'tinyurl.com',  // tinyurl
  's.id',  // s.id
  'cutt.ly',  // cutt.ly
  'rebrand.ly',  // rebrand.ly
  'shorturl.at',  // shorturl.at
  't.ly',  // t.ly
  'rb.gy',  // rb.gy
  'wa.me',  // tautan WhatsApp
  'api.whatsapp.com',  // API WhatsApp
  'chat.whatsapp.com',  // grup WhatsApp
  't.me',  // Telegram
  'telegram.me',  // Telegram (telegram.me)
])

/**
 * Regex pola "pungutan biaya" (kata kunci Indonesia). Flag `i` = tidak peka huruf besar/kecil.
 * Bentuk umumnya `\b( A | B | C ... )\b` dengan `\b` = batas kata dan `|` = atau. Tiap alternatif:
 *   biaya\s+(pendaftaran|administrasi|admin|seragam|training|pelatihan|tes|test|materai|registrasi)
 *        kata "biaya" + spasi (\s+ = satu atau lebih spasi/tab) + salah satu jenis biaya
 *   uang\s+(pendaftaran|jaminan|muka|deposit)    "uang pendaftaran", "uang jaminan", "uang muka", "uang deposit"
 *   wajib\s+(transfer|membayar|bayar)            "wajib transfer", "wajib bayar"
 *   transfer\s+(uang|biaya|dana)                 "transfer uang", dst.
 *   rekening\s+pribadi                           meminta transfer ke rekening pribadi
 *   bayar\s+di\s+muka                            "bayar di muka"
 *   deposit\s+awal                               "deposit awal"
 *   dipungut\s+biaya                             "dipungut biaya" (kalimat sanggahan "tidak dipungut biaya"
 *                                                akan dikecualikan oleh FEE_DISCLAIMER_RE di hasFeeRisk)
 * Kalau diubah: menambah alternatif memperluas deteksi, tetapi risiko peringatan palsu ikut naik.
 */
const FEE_INDICATOR_RE =
  /\b(biaya\s+(pendaftaran|administrasi|admin|seragam|training|pelatihan|tes|test|materai|registrasi)|uang\s+(pendaftaran|jaminan|muka|deposit)|wajib\s+(transfer|membayar|bayar)|transfer\s+(uang|biaya|dana)|rekening\s+pribadi|bayar\s+di\s+muka|deposit\s+awal|dipungut\s+biaya)\b/i  // pola kata yang menandakan pungutan biaya (biaya pendaftaran, uang jaminan, dan sejenisnya)

/**
 * Regex pola "sanggahan" resmi: kalimat yang justru menyatakan TIDAK ada biaya atau memperingatkan penipuan.
 * Bagian polanya:
 *   tidak\s+(pernah\s+)?(dipungut|memungut|dikenakan|ada|meminta)   "tidak dipungut", "tidak pernah memungut", ...
 *   tanpa\s+(dipungut\s+)?biaya                                      "tanpa biaya", "tanpa dipungut biaya"
 *   bebas\s+biaya | gratis | free\s+of\s+charge | no\s+fee           padanan "tanpa biaya" (Indonesia/Inggris)
 *   waspada\s+penipuan | hati-?hati\s+penipuan                       peringatan penipuan (tanda hubung boleh tidak ada: `-?`)
 *   dilarang\s+meminta | bukan\s+untuk\s+dipungut                    larangan meminta biaya
 * Dipakai hanya di hasFeeRisk: klausa yang cocok FEE_INDICATOR_RE tetapi juga cocok regex ini tidak dihitung.
 * Kalau dihapus: lowongan sah yang menulis "tidak dipungut biaya pendaftaran" akan ikut ditandai fee_requested.
 */
const FEE_DISCLAIMER_RE =
  /\b(tidak\s+(pernah\s+)?(dipungut|memungut|dikenakan|ada|meminta)|tanpa\s+(dipungut\s+)?biaya|bebas\s+biaya|gratis|free\s+of\s+charge|no\s+fee|waspada\s+penipuan|hati-?hati\s+penipuan|dilarang\s+meminta|bukan\s+untuk\s+dipungut)\b/i  // pola kalimat pengecualian (misalnya "tidak dipungut biaya" atau "gratis")

/**
 * Regex pola MLM (skema berjenjang) atau janji penghasilan tidak wajar. Flag `i`. Alternatifnya:
 *   member\s+get\s+member | rekrut\s+downline | skema\s+piramida | modal\s+awal\s+rp   frasa khas MLM/piramida
 *   tanpa\s+ijazah[^.\n]{0,40}(gaji|penghasilan)\s*(rp\s*)?(1\d|2\d|3\d|5\d)\s*(jt|juta)
 *        "tanpa ijazah" lalu paling banyak 40 karakter apa saja selain titik/baris baru ([^.\n]{0,40}),
 *        lalu kata gaji/penghasilan, boleh "Rp", lalu angka 1x/2x/3x/5x (10-19, 20-29, 30-39, 50-59) + "jt"/"juta"
 *        (gaji belasan sampai puluhan juta tanpa syarat ijazah)
 *   penghasilan\s+(puluhan|ratusan)\s+juta\s+per\s*(hari|minggu)   janji penghasilan puluhan/ratusan juta per hari/minggu
 */
const MLM_OR_UNREALISTIC_RE =
  /\b(member\s+get\s+member|rekrut\s+downline|skema\s+piramida|modal\s+awal\s+rp|tanpa\s+ijazah[^.\n]{0,40}(gaji|penghasilan)\s*(rp\s*)?(1\d|2\d|3\d|5\d)\s*(jt|juta)|penghasilan\s+(puluhan|ratusan)\s+juta\s+per\s*(hari|minggu))\b/i  // pola MLM atau penghasilan tidak wajar

/**
 * Menentukan apakah teks menyiratkan pungutan biaya dari pelamar.
 *
 * Parameter: text = gabungan judul + deskripsi lowongan.
 * Nilai kembali: true bila ada setidaknya satu klausa yang memuat pola biaya TANPA kalimat sanggahan.
 * Langkah kerja:
 *   1. Teks kosong langsung false.
 *   2. Teks dipecah per klausa di setiap titik, tanda seru/tanya, titik koma, atau baris baru
 *      (regex `[\n.!?;]+` = satu atau lebih karakter pemisah berurutan).
 *   3. Untuk tiap klausa: bila tidak cocok FEE_INDICATOR_RE, lewati; bila cocok FEE_DISCLAIMER_RE, lewati
 *      (itu sanggahan); selain itu kembalikan true.
 *   4. Semua klausa lolos pengecekan: false.
 * Kasus tepi: pemisahan di titik juga memotong angka seperti "Rp 1.000.000", tetapi itu tidak mengganggu
 * karena pola biaya dicari dalam satu klausa saja.
 * Kalau diubah: memindahkan pengecekan sanggahan ke seluruh teks (bukan per klausa) membuat satu kalimat
 * "tidak dipungut biaya" di tempat lain menghapus peringatan untuk klausa berbiaya yang sungguh-sungguh.
 */
function hasFeeRisk(text: string): boolean {
  // Teks kosong: tidak ada risiko.
  if (!text) return false
  // Pecah menjadi kalimat atau klausa.
  const clauses = text.split(/[\n.!?;]+/)
  // Periksa tiap klausa.
  for (const clause of clauses) {
    // Tanpa indikator biaya: lewati.
    if (!FEE_INDICATOR_RE.test(clause)) continue
    // Ada pengecualian ("tidak dipungut biaya"): lewati.
    if (FEE_DISCLAIMER_RE.test(clause)) continue
    // Indikator tanpa pengecualian: berisiko.
    return true
  }
  // Tidak ada klausa berisiko.
  return false
}

/**
 * Mengambil hostname dari URL (huruf kecil, tanpa awalan "www.").
 * Parameter: rawUrl = string URL. Nilai kembali: hostname, atau string kosong bila URL tidak valid.
 * `new URL(...)` melempar galat untuk URL rusak, maka dibungkus try/catch dan galatnya diabaikan (hasil '').
 * `.replace(/^www\./, '')` : `^` = awal string, `www\.` = "www." (titik di-escape), jadi hanya awalan yang dibuang.
 */
function hostOf(rawUrl: string): string {
  // try: URL rusak ditolak.
  try {
    // Hostname huruf kecil tanpa "www.".
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
  } catch {  // URL rusak
    // Kosong.
    return ''
  }
}

/**
 * Menghitung umur lowongan dari tanggal tayangnya.
 *
 * Parameter: postedAt = tanggal tayang (string ISO) atau null/undefined; now = waktu acuan (default sekarang,
 * bisa diganti di tes agar hasil tetap).
 * Nilai kembali: JobFreshnessInfo.
 * Langkah kerja:
 *   1. postedAt kosong atau bukan string: status 'unknown'.
 *   2. Date.parse gagal (hasil NaN, diperiksa dengan Number.isFinite): status 'unknown'.
 *   3. ageDays = selisih milidetik / 86_400_000 (jumlah ms dalam sehari), dibulatkan ke bawah, minimal 0
 *      (Math.max) supaya tanggal di masa depan tidak menghasilkan umur negatif.
 *   4. ageDays > STALE_POSTING_DAYS: status 'stale' dengan label berisi umur; selain itu 'fresh' tanpa label.
 * Catatan: untuk lowongan yang ditempel manual, off-portal-ingest mengisi posted_at dengan waktu penempelan
 * sehingga umurnya 0 dan selalu 'fresh'.
 * Kalau diubah: mengganti `>` menjadi `>=` membuat lowongan yang tepat 30 hari ikut dianggap lama.
 */
export function assessJobFreshness(postedAt: string | null | undefined, now: Date = new Date()): JobFreshnessInfo {
  // Tanggal kosong atau bukan teks: tidak diketahui.
  if (!postedAt || typeof postedAt !== 'string') {
    // Kembalikan unknown.
    return { status: 'unknown', ageDays: null, label: 'Tanggal tayang tidak tercantum' }
  }
  // Ubah teks tanggal ke milidetik.
  const ts = Date.parse(postedAt)
  // Tanggal tidak valid: tidak diketahui.
  if (!Number.isFinite(ts)) {
    // Kembalikan unknown.
    return { status: 'unknown', ageDays: null, label: 'Tanggal tayang tidak tercantum' }
  }
  // Umur dalam hari penuh (tidak negatif).
  const ageDays = Math.max(0, Math.floor((now.getTime() - ts) / 86_400_000))
  // Lebih dari 30 hari: basi.
  if (ageDays > STALE_POSTING_DAYS) {
    // Kembalikan stale beserta keterangan.
    return { status: 'stale', ageDays, label: `Tayang ${ageDays} hari lalu (mungkin sudah tutup)` }
  }
  // Masih baru: fresh tanpa keterangan.
  return { status: 'fresh', ageDays, label: null }
}

/**
 * Fungsi utama: menjalankan semua pemeriksaan keselamatan dan menyusun laporannya.
 *
 * Parameter: job = data lowongan (JobSafetyInput); now = waktu acuan umur lowongan.
 * Nilai kembali: JobSafetyReport { riskLevel, flags, freshness }.
 * Langkah kerja:
 *   1. Gabungkan judul dan deskripsi menjadi satu teks (`combined`).
 *   2. Pungutan biaya (hasFeeRisk) menambah flag `fee_requested` (severity high).
 *   3. Pola MLM/penghasilan tidak wajar menambah flag `mlm_or_unrealistic` (high).
 *   4. Email lamaran: pakai job.apply_email bila ada, kalau tidak ambil dari deskripsi (extractApplyEmail).
 *      Bila domainnya ada di FREEMAIL_DOMAINS, tambah flag `freemail_recruiter` (caution).
 *   5. Kumpulkan semua URL (external_url, url, apply_url, dan URL di deskripsi), cari host pertama yang ada di
 *      SHORTLINK_OR_MESSAGING_HOSTS; bila ada, tambah flag `shortlink_or_messaging` (caution).
 *   6. Umur lowongan: 'stale' menambah `stale_posting` (caution), 'unknown' menambah `missing_posted_date` (info).
 *   7. riskLevel = 'high' bila ada flag high, jika tidak 'caution' bila ada flag caution, jika tidak 'low'.
 * Efek samping: tidak ada (fungsi murni).
 * Kalau diubah: flag `info` sengaja tidak ikut menaikkan riskLevel; bila severity `missing_posted_date`
 * diubah menjadi caution, lowongan tanpa tanggal tidak akan pernah lagi berstatus risiko rendah.
 */
export function assessJobSafety(job: JobSafetyInput, now: Date = new Date()): JobSafetyReport {
  // `String(x ?? '')` : `??` memakai nilai kanan hanya bila kiri null/undefined, lalu dipaksa jadi string.
  // Dengan begitu masukan null atau tidak ada tidak membuat `.trim()` atau regex melempar galat.
  const title = String(job.title ?? '')
  // Deskripsi.
  const desc = String(job.description ?? '')
  // Judul dan deskripsi digabung untuk dipindai.
  const combined = `${title}\n${desc}`.trim()
  // Daftar penanda yang ditemukan.
  const flags: JobSafetyFlag[] = []

  // Ada permintaan biaya (tanpa kalimat pengecualian):
  if (hasFeeRisk(combined)) {
    // tambahkan penanda fee_requested.
    flags.push({
      code: 'fee_requested',  // kode penanda risiko
      severity: 'high',  // tingkat risiko: tinggi
      label: 'Indikasi pungutan biaya',  // judul singkat untuk kartu lowongan
      detail: 'Teks lowongan menyebut biaya pendaftaran/admin/transfer. Rekrutmen resmi tidak memungut biaya dari pelamar.',  // penjelasan untuk pengguna
    })
  }

  // Pola MLM atau penghasilan tidak wajar:
  if (MLM_OR_UNREALISTIC_RE.test(combined)) {
    // tambahkan penanda.
    flags.push({
      code: 'mlm_or_unrealistic',  // kode penanda risiko
      severity: 'high',  // tingkat risiko: tinggi
      label: 'Pola perekrutan tidak wajar',  // judul singkat untuk kartu lowongan
      detail: 'Teks lowongan mengandung pola modal awal, rekrut downline, atau klaim penghasilan tidak wajar.',  // penjelasan untuk pengguna
    })
  }

  // `A && B || C`: bila apply_email berupa string tidak kosong, pakai itu; kalau tidak, cari email di deskripsi.
  // `split('@')[1] ?? ''` di bawah mengambil bagian domain (setelah @), kosong bila tidak ada.
  const email = (typeof job.apply_email === 'string' && job.apply_email.trim()) || extractApplyEmail(desc)
  // Ada email lamar:
  if (email) {
    // Domain email (bagian setelah @).
    const domain = email.toLowerCase().split('@')[1] ?? ''
    // Domain gratis: tambahkan penanda.
    if (FREEMAIL_DOMAINS.has(domain)) {
      // Tambahkan penanda freemail_recruiter.
      flags.push({
        code: 'freemail_recruiter',  // kode penanda risiko
        severity: 'caution',  // tingkat risiko: waspada
        label: 'Email rekruter domain gratis',  // judul singkat untuk kartu lowongan
        detail: `Alamat tujuan memakai domain gratis (${domain}). Pastikan identitas perusahaan sebelum mengirim data sensitif.`,  // penjelasan untuk pengguna
      })
    }
  }

  // Spread `...` menggabungkan dua array menjadi satu. Type guard `(u): u is string` meyakinkan TypeScript bahwa
  // setelah filter semua elemen pasti string (bukan null/undefined) dan tidak kosong.
  const urls = [
    ...[job.external_url, job.url, job.apply_url].filter((u): u is string => typeof u === 'string' && u.trim() !== ''),  // URL dari data lowongan (buang yang kosong)
    ...extractUrlsFromText(desc),  // dan URL di dalam deskripsi
  ]
  // Ubah tiap URL menjadi hostname, lalu ambil yang PERTAMA yang ada di daftar host berisiko (`find`).
  // `h &&` membuang hostname kosong (URL rusak) sebelum pencarian di Set.
  const riskyHost = urls.map(hostOf).find((h) => h && SHORTLINK_OR_MESSAGING_HOSTS.has(h))
  // Ada host berisiko: tambahkan penanda.
  if (riskyHost) {
    // Tambahkan penanda shortlink_or_messaging.
    flags.push({
      code: 'shortlink_or_messaging',  // kode penanda risiko
      severity: 'caution',  // tingkat risiko: waspada
      label: 'Tautan pendek atau chat langsung',  // judul singkat untuk kartu lowongan
      detail: `Lowongan mengarahkan ke ${riskyHost}. Periksa tujuan tautan dan hindari mengirim data sensitif (KTP/OTP) lewat chat.`,  // penjelasan untuk pengguna
    })
  }

  // Hitung keterangan umur lowongan.
  const freshness = assessJobFreshness(job.posted_at, now)
  // Lowongan basi: tambahkan penanda.
  if (freshness.status === 'stale') {
    // Tambahkan penanda stale_posting.
    flags.push({
      code: 'stale_posting',  // kode penanda risiko
      severity: 'caution',  // tingkat risiko: waspada
      label: `Lowongan lama (${freshness.ageDays} hari)`,  // judul singkat untuk kartu lowongan
      detail: 'Lowongan sudah tayang lebih dari 30 hari; pastikan posisi masih dibuka sebelum melamar.',  // penjelasan untuk pengguna
    })
  // Tanggal tak diketahui: penanda informasi.
  } else if (freshness.status === 'unknown') {
    // Tambahkan penanda missing_posted_date.
    flags.push({
      code: 'missing_posted_date',  // kode penanda risiko
      severity: 'info',  // tingkat risiko: informasi
      label: 'Tanggal tayang tidak tercantum',  // judul singkat untuk kartu lowongan
      detail: 'Sumber lowongan tidak mencantumkan tanggal terbit.',  // penjelasan untuk pengguna
    })
  }

  // Ternary bersarang: high jika ada flag high; jika tidak, caution jika ada flag caution; jika tidak, low.
  // `.some(...)` bernilai true bila setidaknya satu elemen memenuhi syarat.
  const riskLevel: SafetyRiskLevel = flags.some((f) => f.severity === 'high')
    ? 'high'  // ada penanda tinggi: high
    : flags.some((f) => f.severity === 'caution')  // ada penanda waspada?
      ? 'caution'  // waspada
      : 'low'  // tidak ada penanda berat: rendah

  // Kembalikan tingkat risiko, penanda, dan keterangan umur.
  return { riskLevel, flags, freshness }
}
