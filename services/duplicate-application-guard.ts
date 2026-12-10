/**
 * services/duplicate-application-guard.ts: penjaga lamaran ganda: mencegah pengguna mengirim dua lamaran ke lowongan atau posisi yang sama, dan menyediakan bahan yang sama untuk penanda "sudah dilamar" di /jobs.
 *
 * PERAN FILE
 * Applify dapat mengirim lamaran sungguhan, jadi lamaran ganda ke perusahaan yang sama harus dicegah. Berkas ini menjawab: "sudah pernah dikirim belum?" Sumber kebenarannya baris `ai_applications` milik pengguna berstatus terkirim (bukan log), supaya lamaran yang ditandai terkirim manual ikut terhitung.
 * Dua lowongan dianggap SAMA bila `job_id` sama, atau nama perusahaan dan judul posisinya sama setelah dinormalkan (lowongan yang sama ter-scrape dua kali dengan id berbeda). Posisi BERBEDA di perusahaan yang sama diperbolehkan (REQ-072, keputusan Hans 4 Des 2026).
 * Pembacaan data (`loadSentApplications`, `loadSentJobInfo`) dipisah dari pencocokan murni (`matchSent*`) supaya penanda di /jobs memakai aturan yang sama persis untuk banyak lowongan sekaligus. Galat database menolak kirim (fail closed).
 * Berkas ini memuat penanda BEKU (SentRow, hasil uji end-to-end 4 Des 2026): jangan ubah perilakunya kecuali tugas menyebut berkas ini.
 *
 * POSISI DI ALUR APPLIFY
 * - api/routes/approval.ts: POST /api/approvals/:id/approve memakai `findSubmittedDuplicate`, `duplicateApplicationMessage`, `ALREADY_APPLIED_CODE`, `DuplicateCheckError` (balasan 409 `already_applied`).
 * - services/extension-runner.ts: `authorize-submit` ekstensi (POST /api/extension/authorize-submit di api/routes/extension.ts) memakai pemeriksaan yang sama.
 * - services/rerun-guard.ts (POST /api/approvals/:id/rerun) dan services/extension-consent.ts (POST /api/approvals/:id/extension-consent) memakai `duplicateReplyForApproval`.
 * - services/applied-status.ts (POST /api/jobs/applied-status di api/routes/jobs.ts) memakai pembaca dan pencocok untuk penanda di /jobs.
 *
 * ANALOGI LARAVEL
 * Mirip aturan validasi unik gabungan (`unique:applications,user_id,job_id`) ditambah pencocokan fuzzy nama perusahaan, dijalankan sebagai Policy sebelum aksi "kirim".
 *
 * DAFTAR ISI
 * - SENT_APPLICATION_STATUSES, MAX_SENT_ROWS, JOB_ID_CHUNK, DROP_WORDS, DROP_SUFFIXES, MIN_STEM: konstanta.
 * - normalizeCompanyName, normalizeJobTitle: penyeragam teks.
 * - DuplicateApplicationMatch, DuplicateCheckInput, DuplicateCheckError, SentRow, SentJobInfo: tipe.
 * - isSent, whenOf: pembantu baris.
 * - loadSentApplications, loadSentJobInfo: pembaca data.
 * - matchSentSameJob, matchSentSamePosition, matchSentSameCompany: pencocok murni.
 * - findSubmittedDuplicate: titik masuk penjaga.
 * - MONTHS_ID, formatIndonesianDate, duplicateApplicationMessage, ALREADY_APPLIED_CODE: pesan untuk pengguna.
 * - ApprovalDuplicateRef, DuplicateReply, duplicateReplyForApproval: pemeriksaan untuk persetujuan yang diantrekan ulang.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Bagaimana lowongan yang sama dengan penulisan berbeda dikenali? `normalizeCompanyName` membuang aksen, kata badan usaha (PT, Tbk, Inc, Ltd), kata "group" atau "career", dan akhiran domain (.com, .id), sehingga "Cermati.com" sama dengan "Cermati" dan "Amar Bank" sama dengan "amarbank".
 * 2. Kenapa data diambil dari `ai_applications`, bukan log? Lamaran yang ditandai terkirim manual juga tercatat di sana, jadi tidak lolos dari penjagaan.
 * 3. Apa yang terjadi bila database gagal dibaca? Pengiriman ditolak (fail closed): lebih baik tidak mengirim daripada berisiko mengirim ganda.
 * 4. Kenapa posisi berbeda di perusahaan sama diperbolehkan? Keputusan Hans (REQ-072): pengguna boleh melamar beberapa posisi di satu perusahaan; yang dicegah hanya posisi yang sama.
 */
// Tipe `GuardDb` (services/queue-guard.ts): antarmuka klien database minimal; `import type` = hanya untuk pemeriksaan tipe.
import type { GuardDb } from './queue-guard.js'

/**
 * Penjaga lamaran ganda: satu pengguna tidak boleh mengirim dua lamaran ke lowongan/posisi yang sama
 * (baik berdasarkan `job_id` yang sama, maupun kombinasi perusahaan + judul posisi yang dinormalkan sama).
 * Posisi yang berbeda di perusahaan yang sama DIPERBOLEHKAN (REQ-072 / UAT-065, keputusan Hans 4 Des 2026).
 * Dipakai di titik backend yang mengizinkan kirim sungguhan (`authorize-submit` ekstensi, `POST /api/approvals/:id/approve`,
 * `rerun`, dan `extension-consent`). Sumber kebenarannya baris `ai_applications` milik pengguna yang sudah berstatus
 * terkirim, bukan log, supaya lamaran yang ditandai terkirim manual ikut terhitung.
 *
 * Aturan:
 *   1. Status yang dihitung terkirim: `submitted`, `follow_up`, `responded`, dan `closed` yang punya `submitted_at`
 *      (sama dengan hitungan dashboard di FE). `draft` dan `ready` tidak dihitung.
 *   2. Lowongan/posisi sama = `job_id` sama, ATAU (`normalizeCompanyName` sama DAN `normalizeJobTitle` sama).
 *      Posisi berbeda di perusahaan yang sama TIDAK memblokir kirim (`matchSentSameCompany` hanya untuk info di `/jobs`).
 *   3. Baris `ai_applications` milik persetujuan yang sedang diperiksa dikecualikan.
 *   4. Galat database menolak kirim (fail closed), seperti pemeriksaan kuota.
 *
 * Pembacaan data dan pencocokan dipisah menjadi `loadSentApplications`, `loadSentJobInfo`, `matchSentSameJob`,
 * `matchSentSamePosition`, dan `matchSentSameCompany`, supaya penanda "sudah dilamar" di /jobs (`services/applied-status.ts`)
 * memakai aturan dan data yang sama persis, untuk banyak lowongan sekaligus, tanpa aturan kedua.
 */

// `as const` membuat daftar ini hanya-baca dengan tipe literal (`'submitted' | 'follow_up' | 'responded' | 'closed'`). Dipakai sebagai filter `status IN (...)`.
/** Status yang pasti berarti lamaran sudah terkirim. `closed` dihitung hanya bila `submitted_at` terisi. */
export const SENT_APPLICATION_STATUSES = ['submitted', 'follow_up', 'responded', 'closed'] as const

/** Batas baris `ai_applications` yang dibaca per pemeriksaan, dan ukuran satu kueri `jobs`. */
// `MAX_SENT_ROWS` = 1000: batas `LIMIT` pembacaan `ai_applications` per pemeriksaan. `JOB_ID_CHUNK` = 100: jumlah id per query `jobs` agar URL tidak terlalu panjang.
const MAX_SENT_ROWS = 1000
const JOB_ID_CHUNK = 100  // jumlah id lowongan per kueri `jobs`

// DROP_WORDS: kata yang dibuang dari nama perusahaan sebelum dibandingkan (badan usaha PT, Tbk, Inc, Ltd, serta "group", "careers", "career").
const DROP_WORDS = new Set(['pt', 'tbk', 'inc', 'ltd', 'group', 'careers', 'career'])
/** Akhiran yang dibuang juga pada nama tersambung ("GoToGroup"). Hanya kata panjang yang aman dibuang tanpa spasi. */
const DROP_SUFFIXES = ['careers', 'career', 'group']
// MIN_STEM = 3: nama minimal 3 karakter setelah akhiran dibuang, supaya nama pendek seperti "Group" tidak habis.
const MIN_STEM = 3

// normalizeCompanyName: menyeragamkan nama perusahaan untuk dibandingkan.
//
// Parameter: `raw` (nilai apa saja). Nilai kembali: teks hanya berisi huruf kecil dan angka; kosong bila tidak bisa dibandingkan (pemanggil tidak boleh menganggapnya cocok).
// Langkah: (1) bukan string = kosong; (2) lipat aksen (`normalize('NFD')`, lalu buang tanda gabung Unicode U+0300 sampai U+036F) dan huruf kecil; (3) simpan bentuk "padat" (`compactAll`, hanya a-z0-9) sebagai cadangan;
// (4) buang akhiran domain ".co.id", ".com", ".id" bila tidak diikuti huruf atau angka (`(?![a-z0-9])` = lookahead negatif); (5) pecah di semua karakter bukan huruf/angka, buang kata di `DROP_WORDS`, gabung kembali tanpa spasi; (6) buang akhiran "careers", "career", "group" berulang selama sisa nama masih minimal 3 karakter; (7) bila hasil kosong pakai `compactAll`.
/**
 * Samakan penulisan nama perusahaan: huruf kecil, tanpa aksen, tanpa kata badan usaha (pt, tbk, inc, ltd), tanpa
 * "group", "career", "careers", tanpa ".com", ".id", ".co.id", lalu hanya huruf dan angka.
 * "GoTo Group" = "GoToGroup" = "goto", "Amar Bank" = "amarbank", "Cermati.com" = "cermati".
 * Hasil kosong berarti nama tidak bisa dibandingkan; pemanggil tidak boleh menganggapnya cocok.
 */
export function normalizeCompanyName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  // `folded`: nama tanpa aksen dan huruf kecil. Regex menghapus rentang karakter gabung (aksen) setelah dekomposisi NFD, lalu `toLowerCase()`.
  const folded = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  const compactAll = folded.replace(/[^a-z0-9]+/g, '')  // nama kompak: huruf dan angka saja (cadangan)
  // Regex `\.(?:co\.id|com|id)(?![a-z0-9])` mencari ".co.id", ".com", atau ".id" yang berdiri di akhir kata (tidak diikuti huruf atau angka). Flag `g` = semua kemunculan.
  const noDomain = folded.replace(/\.(?:co\.id|com|id)(?![a-z0-9])/g, '')
  // Pecah di sembarang rangkaian karakter bukan a-z0-9 (`/[^a-z0-9]+/`), buang token kosong dan kata di `DROP_WORDS`, lalu gabung tanpa pemisah.
  let out = noDomain
    .split(/[^a-z0-9]+/)  // pecah di semua karakter bukan huruf atau angka
    .filter((t) => t && !DROP_WORDS.has(t))  // buang token kosong dan kata badan usaha
    .join('')  // gabung tanpa pemisah
  // Ulangi selama masih ada akhiran yang bisa dibuang: "GoToGroup" menjadi "goto", dan nama seperti "xcareersgroup" dapat dibuang dua kali. `endsWith` memeriksa akhiran; `slice(0, -n)` membuang n karakter terakhir.
  let stripped = true
  while (stripped) {  // ulangi selama masih ada akhiran yang bisa dibuang
    stripped = false  // anggap belum ada pembuangan pada putaran ini
    for (const suffix of DROP_SUFFIXES) {  // periksa tiap akhiran
      if (out.endsWith(suffix) && out.length - suffix.length >= MIN_STEM) {  // akhiran cocok dan sisa nama minimal 3 karakter
        out = out.slice(0, -suffix.length)  // buang akhiran
        stripped = true  // tandai ada perubahan, lalu ulangi
      }
    }
  }
  // Nama yang habis dibuang seluruhnya (mis. "Group") tetap bisa dibandingkan memakai bentuk tersambungnya.
  return out || compactAll
}

/**
 * normalizeJobTitle: menyeragamkan judul posisi: bukan string = kosong; lipat aksen, huruf kecil, tanda baca menjadi satu spasi, `trim`. Kosong berarti judul tidak bisa dibandingkan. Dipakai untuk mendeteksi lowongan kembar antar baris `jobs`.
 */
// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Samakan penulisan judul posisi untuk deteksi lowongan kembar antar baris `jobs`: huruf kecil, tanpa aksen,
 * tanda baca menjadi spasi tunggal. Kosong berarti judul tidak bisa dibandingkan.
 */
export function normalizeJobTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''  // bukan string: kosong
  // Rantai pemrosesan: lipat aksen (NFD), hapus tanda gabung, huruf kecil, ganti rangkaian bukan huruf/angka dengan satu spasi, lalu `trim`.
  return raw
    .normalize('NFD')  // lipat aksen (NFD)
    .replace(/[̀-ͯ]/g, '')  // hapus tanda aksen
    .toLowerCase()  // huruf kecil
    .replace(/[^a-z0-9]+/g, ' ')  // rangkaian bukan huruf dan angka menjadi satu spasi
    .trim()  // buang spasi tepi
}

/**
 * DuplicateApplicationMatch: hasil kecocokan: `kind` (`same_job` = lowongan atau posisi sama, `same_company` = perusahaan sama), `applicationId` (lamaran terkirim yang cocok), `jobId`, `company` (nama perusahaan lowongan yang sudah dilamar), `submittedAt` (waktu kirim ISO).
 */
export interface DuplicateApplicationMatch {
  kind: 'same_job' | 'same_company'  // jenis kecocokan: lowongan sama atau perusahaan sama
  applicationId: string  // id lamaran terkirim yang cocok
  jobId: string  // id lowongan pada lamaran itu
  /** Nama perusahaan pada lowongan yang sudah dilamar. */
  company: string | null
  /** Waktu kirim (ISO) bila diketahui. */
  submittedAt: string | null
}

/**
 * DuplicateCheckInput: masukan penjaga: `jobId`, `company`, `jobTitle` (opsional, untuk mendeteksi lowongan kembar), dan `excludeApplicationId` (lamaran milik persetujuan yang sedang diperiksa, tidak dihitung sebagai ganda).
 */
export interface DuplicateCheckInput {
  jobId: string | null | undefined  // id lowongan yang akan dilamar
  company: string | null | undefined  // perusahaan
  /** Judul posisi yang akan dilamar; dipakai mendeteksi baris lowongan kembar di perusahaan yang sama. */
  jobTitle?: string | null | undefined
  /** `ai_applications.id` milik persetujuan yang sedang diperiksa; tidak dihitung sebagai ganda. */
  excludeApplicationId?: string | null
}

/**
 * DuplicateCheckError: galat khusus bila database gagal dibaca. Penerima menolak kirim (fail closed) dan membalas 500 `duplicate_check_failed` atau sejenisnya.
 */
export class DuplicateCheckError extends Error {
  constructor(message: string) {
    super(message)  // teruskan pesan ke kelas induk `Error`
    this.name = 'DuplicateCheckError'  // nama galat
  }
}

// SentRow: satu baris `ai_applications` yang dibaca penjaga: id, id lowongan, status, `submitted_at`, `updated_at`.
// STATUS UAT-023: SELESAI | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts) | E2E LOLOS 2026-12-04 oleh Claude (/jobs: Dexa Group dan Metrodata bertanda sudah dilamar, 7 kartu Dexa lain bertanda perusahaan sama, bukti vault 51) | BEKU: jangan ubah
// Refactor tanpa perubahan perilaku findSubmittedDuplicate: pembacaan dan pencocokan dipecah agar dipakai bersama penanda /jobs.
export interface SentRow {
  id: string  // id lamaran
  job_id: string  // id lowongan
  status: string  // status lamaran
  submitted_at: string | null  // waktu kirim
  updated_at: string | null  // waktu pembaruan
}

/**
 * isSent: apakah baris dihitung terkirim. Status `closed` hanya dihitung bila `submitted_at` berisi teks tak kosong (lamaran yang ditutup tanpa pernah dikirim tidak dihitung); status lain dihitung selama bukan `draft` atau `ready`. Pengaman kedua setelah filter status di query.
 */
const isSent = (r: SentRow): boolean =>
  r.status === 'closed' ? typeof r.submitted_at === 'string' && r.submitted_at.trim() !== '' : r.status !== 'draft' && r.status !== 'ready'  // `closed` dihitung terkirim hanya bila ada waktu kirim; selain itu bukan draft atau ready

/** Waktu kirim yang dipakai pesan dan penanda: `submitted_at`, cadangannya `updated_at`. */
// `submitted_at || updated_at || null`: ambil yang pertama tidak kosong; operator `||` juga menganggap string kosong sebagai tidak ada.
const whenOf = (r: SentRow): string | null => r.submitted_at || r.updated_at || null

/** Perusahaan (dan judul) lowongan yang sudah dilamar, per `job_id`. */
// SentJobInfo: kamus (`Map`) dari id lowongan ke nama perusahaan dan judulnya, untuk lowongan yang pernah dilamar.
export type SentJobInfo = Map<string, { company: string; title: string | null }>

// loadSentApplications: membaca lamaran terkirim milik pengguna, terbaru dulu.
//
// Parameter: `db`, `userId`, `excludeApplicationId` (opsional). Nilai kembali: `Promise<SentRow[]>`. Melempar `DuplicateCheckError` bila query gagal.
// SQL: `SELECT id, job_id, status, submitted_at, updated_at FROM ai_applications WHERE user_id = ? AND status IN ('submitted','follow_up','responded','closed') ORDER BY updated_at DESC LIMIT 1000`. Hasil disaring di JavaScript: lolos `isSent` dan bukan lamaran yang dikecualikan.
/**
 * Baca lamaran terkirim milik pengguna, terbaru dulu. Satu kueri `ai_applications` yang disaring `user_id`. Dipakai bersama
 * oleh `findSubmittedDuplicate` (penjaga kirim) dan `appliedStatusForJobs` (penanda di /jobs), supaya keduanya membaca data
 * dan aturan "terkirim" yang sama. Melempar `DuplicateCheckError` bila database gagal dibaca.
 */
export async function loadSentApplications(db: GuardDb, userId: string, excludeApplicationId?: string | null): Promise<SentRow[]> {
  // Padanan SQL: `SELECT id, job_id, status, submitted_at, updated_at FROM ai_applications WHERE user_id = ? AND status
  // IN ('submitted', 'follow_up', 'responded', 'closed') ORDER BY updated_at DESC LIMIT 1000`.
  const { data, error } = await db  // ambil lamaran terkirim
    .from('ai_applications')  // tabel lamaran
    .select('id, job_id, status, submitted_at, updated_at')  // kolom yang dibutuhkan
    .eq('user_id', userId)  // milik pengguna ini
    .in('status', [...SENT_APPLICATION_STATUSES])  // hanya status terkirim
    .order('updated_at', { ascending: false })  // terbaru dulu
    .limit(MAX_SENT_ROWS)  // paling banyak 1000 baris
  if (error) throw new DuplicateCheckError(`ai_applications lookup failed: ${error.message ?? error.code ?? 'unknown'}`)  // galat: lempar DuplicateCheckError (gagal tertutup)

  // Id yang dikecualikan diubah menjadi teks (kosong bila tidak ada); `filter` membuang baris null (`r &&`), yang tidak terhitung terkirim, dan lamaran milik persetujuan yang sedang diperiksa.
  const exclude = excludeApplicationId ? String(excludeApplicationId) : ''
  return ((data ?? []) as SentRow[]).filter((r) => r && isSent(r) && String(r.id) !== exclude)  // saring: baris terkirim dan bukan yang dikecualikan
}

// loadSentJobInfo: membaca perusahaan dan judul lowongan-lowongan yang sudah dilamar. Langkah: ambil id unik (`new Set`), baca per 100 id (SQL: `SELECT id, company, title FROM jobs WHERE id IN (...)`), simpan ke `Map` hanya bila `company` berupa string. Galat query = `DuplicateCheckError`.
/** Nama perusahaan dan judul untuk lowongan-lowongan yang sudah dilamar (kueri `jobs` per 100 id, bukan per baris). */
export async function loadSentJobInfo(db: GuardDb, rows: readonly SentRow[]): Promise<SentJobInfo> {
  const jobIds = [...new Set(rows.map((r) => String(r.job_id)))]  // id lowongan unik
  const info: SentJobInfo = new Map()  // peta id lowongan ke info
  for (let i = 0; i < jobIds.length; i += JOB_ID_CHUNK) {  // per 100 id
    const chunk = jobIds.slice(i, i + JOB_ID_CHUNK)  // potongan id
    // Padanan SQL: `SELECT id, company, title FROM jobs WHERE id IN (...)`.
    const { data: jobs, error: jobsErr } = await db.from('jobs').select('id, company, title').in('id', chunk)  // ambil perusahaan dan judul
    if (jobsErr) throw new DuplicateCheckError(`jobs lookup failed: ${jobsErr.message ?? jobsErr.code ?? 'unknown'}`)  // galat: DuplicateCheckError
    for (const j of (jobs ?? []) as Array<{ id: string; company: string | null; title?: string | null }>) {  // tiap baris lowongan
      if (j?.id && typeof j.company === 'string') {  // perusahaan berupa teks
        info.set(String(j.id), { company: j.company, title: typeof j.title === 'string' ? j.title : null })  // simpan perusahaan dan judul
      }
    }
  }
  return info  // kembalikan info
}

// matchSentSameJob: mencari lamaran terkirim dengan `job_id` yang sama. `rows.find` mengambil yang pertama (terbaru, karena data terurut). Tanpa `jobId` = null. Murni (tanpa database).
/** Lowongan sama didahulukan: baris terkirim dengan `job_id` yang sama. Murni, tanpa database. */
export function matchSentSameJob(rows: readonly SentRow[], jobId: string | null | undefined): DuplicateApplicationMatch | null {
  const id = jobId ? String(jobId) : ''  // id lowongan, kosong bila tidak ada
  if (!id) return null  // tanpa id: null
  const sameJob = rows.find((r) => String(r.job_id) === id)  // lamaran terkirim pertama (terbaru) dengan lowongan sama
  if (!sameJob) return null  // tidak ada: null
  return { kind: 'same_job', applicationId: String(sameJob.id), jobId: String(sameJob.job_id), company: null, submittedAt: whenOf(sameJob) }  // kecocokan lowongan sama
}

// matchSentSamePosition: mencari lamaran terkirim pada baris lowongan LAIN yang posisinya sama (lowongan yang sama ter-scrape dua kali). Parameter: `rows`, `info`, `company`, `jobTitle`. Perusahaan dan judul hasil normalisasi keduanya harus tidak kosong dan sama dengan salah satu lamaran terkirim.
// Hasil berjenis `same_job` (posisi sama) dengan `company` dari info lowongan itu. Murni.
// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Posisi sama pada baris `jobs` lain (mis. lowongan yang sama ter-scrape dua kali): nama perusahaan yang dinormalkan
 * sama DAN judul posisi yang dinormalkan sama. Posisi berbeda di perusahaan sama tidak cocok. Murni, tanpa database.
 */
export function matchSentSamePosition(
  rows: readonly SentRow[],  // lamaran terkirim
  info: SentJobInfo,  // info lowongan terkirim
  company: string | null | undefined,  // perusahaan lowongan yang akan dilamar
  jobTitle: string | null | undefined  // judul lowongan yang akan dilamar
): DuplicateApplicationMatch | null {  // hasil: kecocokan atau null
  const wantedCompany = normalizeCompanyName(company)  // nama perusahaan dinormalkan
  const wantedTitle = normalizeJobTitle(jobTitle)  // judul dinormalkan
  if (!wantedCompany || !wantedTitle) return null  // salah satu kosong: tidak bisa dibandingkan
  for (const r of rows) {  // tiap lamaran terkirim
    const known = info.get(String(r.job_id))  // info lowongan lamaran itu
    if (known && normalizeCompanyName(known.company) === wantedCompany && normalizeJobTitle(known.title) === wantedTitle) {  // perusahaan dan judul sama setelah normalisasi
      return {  // kecocokan posisi sama
        kind: 'same_job',  // jenis kecocokan
        applicationId: String(r.id),  // id lamaran
        jobId: String(r.job_id),  // id lowongan
        company: known.company,  // perusahaan
        submittedAt: whenOf(r),  // waktu kirim
      }
    }
  }
  return null  // tidak ada: null
}

// matchSentSameCompany: mencari lamaran terkirim ke perusahaan yang sama (nama dinormalkan sama), tanpa memandang judul. Hanya untuk penanda informatif di /jobs; BUKAN pemblokir kirim. Hasil menyertakan `jobTitle` lowongan yang sudah dilamar. `rows` terurut terbaru dulu, jadi kecocokan pertama = lamaran terakhir ke perusahaan itu.
/**
 * Perusahaan sama (untuk penanda informatif di /jobs, BUKAN pemblokir kirim): nama yang dinormalkan
 * (`normalizeCompanyName`) sama dengan nama lowongan yang sudah dilamar. `rows` sudah terurut dari yang terbaru,
 * jadi kecocokan pertama = lamaran terakhir ke perusahaan itu. Murni, tanpa database.
 */
export function matchSentSameCompany(
  rows: readonly SentRow[],  // lamaran terkirim
  info: SentJobInfo,  // info lowongan terkirim
  company: string | null | undefined  // perusahaan lowongan yang dilihat
): (DuplicateApplicationMatch & { jobTitle: string | null }) | null {  // hasil: kecocokan beserta judul lama
  const wanted = normalizeCompanyName(company)  // nama dinormalkan
  if (!wanted) return null  // kosong: null
  for (const r of rows) {  // tiap lamaran terkirim
    const known = info.get(String(r.job_id))  // info lowongan lamaran itu
    if (known && normalizeCompanyName(known.company) === wanted) {  // perusahaan sama setelah normalisasi
      return {
        kind: 'same_company',  // jenis kecocokan
        applicationId: String(r.id),  // id lamaran
        jobId: String(r.job_id),  // id lowongan
        company: known.company,  // perusahaan
        submittedAt: whenOf(r),  // waktu kirim
        jobTitle: known.title,  // judul lowongan lama
      }
    }
  }
  return null  // tidak ada: null
}

// findSubmittedDuplicate: titik masuk penjaga lamaran ganda.
//
// Parameter: `db`, `userId`, `input` (`DuplicateCheckInput`). Nilai kembali: `Promise<DuplicateApplicationMatch | null>`: kecocokan bila ada, null bila boleh lanjut. Melempar `DuplicateCheckError` bila database gagal.
// Langkah: (1) tanpa `jobId` dan tanpa pasangan perusahaan dan judul = null (tidak ada yang dibandingkan); (2) baca lamaran terkirim pengguna (tidak ada = null); (3) cocok `job_id` sama = kembalikan dengan nama perusahaan dari masukan;
// (4) bila perusahaan dan judul tersedia, baca info lowongan terkirim lalu cari posisi yang sama; (5) selain itu null (posisi berbeda di perusahaan sama diizinkan).
// Kalau diubah: mengembalikan `same_company` sebagai pemblokir membatalkan keputusan REQ-072.
// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/applied-status.test.ts, tests/rerun-consent-duplicate.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
/**
 * Cari lamaran terkirim milik pengguna untuk lowongan atau posisi yang sama (`job_id` sama, atau perusahaan + judul
 * posisi yang dinormalkan sama). Posisi berbeda di perusahaan yang sama diizinkan (mengembalikan null).
 * Melempar `DuplicateCheckError` bila database gagal dibaca (pemanggil menolak kirim).
 */
export async function findSubmittedDuplicate(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  input: DuplicateCheckInput  // masukan pemeriksaan
): Promise<DuplicateApplicationMatch | null> {  // hasil: kecocokan atau null
  const jobId = input.jobId ? String(input.jobId) : ''  // id lowongan, kosong bila tidak ada
  const wantedCompany = normalizeCompanyName(input.company)  // perusahaan dinormalkan
  const wantedTitle = normalizeJobTitle(input.jobTitle)  // judul dinormalkan
  if (!jobId && (!wantedCompany || !wantedTitle)) return null  // tanpa id, dan tanpa perusahaan atau judul: tidak ada yang bisa dibandingkan

  const rows = await loadSentApplications(db, userId, input.excludeApplicationId)  // baca lamaran terkirim milik pengguna
  if (rows.length === 0) return null  // belum ada lamaran: tidak ganda

  const sameJob = matchSentSameJob(rows, jobId)  // cek lowongan yang sama persis lebih dulu
  if (sameJob) return { ...sameJob, company: input.company ?? null }  // ketemu: ganda
  if (!wantedCompany || !wantedTitle) return null  // tanpa perusahaan atau judul: berhenti

  return matchSentSamePosition(rows, await loadSentJobInfo(db, rows), input.company, input.jobTitle)  // cek posisi yang sama di baris lowongan lain
}

// MONTHS_ID: nama bulan bahasa Indonesia, indeks 0 sampai 11, dipakai `formatIndonesianDate`.
const MONTHS_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',  // nama bulan
]

// formatIndonesianDate: tanggal berbahasa Indonesia pada zona waktu WIB (UTC+7). Langkah: tanpa nilai atau tanggal tak terbaca = teks kosong; geser waktu +7 jam (`7 * 60 * 60 * 1000` ms) lalu baca bagian tanggal UTC (`getUTC...`), jadi hasilnya tanggal WIB walaupun server berjalan di zona lain.
/** Tanggal Indonesia ("29 November 2026") pada zona waktu WIB. String kosong bila tanggal tidak terbaca. */
export function formatIndonesianDate(iso: string | null | undefined): string {
  if (!iso) return ''  // tanpa nilai: kosong
  const t = new Date(iso).getTime()  // waktu dalam ms
  if (!Number.isFinite(t)) return ''  // tidak terbaca: kosong
  const d = new Date(t + 7 * 60 * 60 * 1000)  // geser +7 jam ke WIB
  return `${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()]} ${d.getUTCFullYear()}`  // format "tanggal bulan tahun"
}

// duplicateApplicationMessage: kalimat 409 untuk pengguna. Nama = nama perusahaan di persetujuan, atau nama pada kecocokan, atau "perusahaan ini". Bila tanggal ada: "pada <tanggal>", kalau tidak: "sebelumnya".
/** Pesan 409 `already_applied` untuk pengguna. `company` = nama yang dilihat pengguna pada persetujuan ini. */
export function duplicateApplicationMessage(match: DuplicateApplicationMatch, company: string | null | undefined): string {
  const name = (company ?? '').trim() || (match.company ?? '').trim() || 'perusahaan ini'  // nama perusahaan
  const date = formatIndonesianDate(match.submittedAt)  // tanggal kirim
  return `Kamu sudah mengirim lamaran ke ${name}${date ? ` pada ${date}` : ' sebelumnya'}. Lamaran tidak dikirim lagi agar tidak dobel.`  // kalimat pesan 409
}

// ALREADY_APPLIED_CODE: nilai `already_applied` pada kolom `code` jawaban 409; dibaca ekstensi dan frontend untuk menampilkan pesan yang tepat.
/** Kode galat 409 yang dibaca ekstensi dan FE. */
export const ALREADY_APPLIED_CODE = 'already_applied'

// ApprovalDuplicateRef: bagian persetujuan yang dibutuhkan pemeriksaan: id lowongan, id lamaran, nama perusahaan, dan judul (semuanya opsional).
export interface ApprovalDuplicateRef {
  job_id?: string | null  // id lowongan
  application_id?: string | null  // id lamaran
  company?: string | null  // perusahaan
  job_title?: string | null  // judul
}

// DuplicateReply: jawaban HTTP siap kirim: `status` 409 (lamaran ganda) atau 500 (pemeriksaan gagal) beserta isi `{ error, code }`. Tipe `409 | 500` hanya mengizinkan dua angka itu.
export interface DuplicateReply {
  status: 409 | 500  // 409 untuk ganda, 500 untuk pemeriksaan gagal
  body: { error: string; code: string }  // isi jawaban
}

// duplicateReplyForApproval: pemeriksaan lamaran ganda untuk persetujuan yang SUDAH disetujui dan diantrekan ulang (`rerun`, `extension-consent`), dengan aturan yang sama seperti `approve` dan `authorize-submit`.
//
// Parameter: `db`, `userId`, `approval` (`ApprovalDuplicateRef`). Nilai kembali: `Promise<DuplicateReply | null>`: null = boleh lanjut.
// Langkah: (1) ambil id lowongan, nama perusahaan, dan judul dari persetujuan; (2) bila ada id lowongan, baca baris `jobs` (SQL: `SELECT id, company, title FROM jobs WHERE id = ? LIMIT 1`) dan pakai nilainya bila terisi (lebih segar daripada salinan di persetujuan);
// (3) panggil `findSubmittedDuplicate` dengan mengecualikan lamaran milik persetujuan ini; (4) cocok = balasan 409 `already_applied`; (5) `DuplicateCheckError` = balasan 500 `duplicate_check_failed` (fail closed, tidak ada yang diantrekan; pesan galat dicatat di log server saja); galat lain dilempar ulang.
// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/duplicate-application-guard.test.ts, tests/rerun-consent-duplicate.test.ts) | E2E BELUM
/**
 * Pemeriksaan lamaran ganda untuk persetujuan yang SUDAH disetujui dan akan diantrekan lagi (`rerun` dan
 * `extension-consent`), dengan aturan yang sama seperti `approve` dan `authorize-submit`. Mengembalikan jawaban 409
 * `already_applied` bila pengguna sudah mengirim ke lowongan/posisi yang sama, atau 500 `duplicate_check_failed`
 * bila database gagal dibaca (fail closed: tidak ada yang diantrekan). Null berarti boleh lanjut.
 */
export async function duplicateReplyForApproval(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  approval: ApprovalDuplicateRef  // persetujuan yang diperiksa
): Promise<DuplicateReply | null> {  // hasil: jawaban penolakan atau null
  try {  // galat database harus menjadi jawaban 500
    const jobId = approval.job_id ? String(approval.job_id) : ''  // id lowongan
    let company = typeof approval.company === 'string' ? approval.company : null  // perusahaan dari persetujuan
    let jobTitle = typeof approval.job_title === 'string' ? approval.job_title : null  // judul dari persetujuan
    if (jobId) {  // baca lowongan bila ada id
      // `.maybeSingle()` = paling banyak satu baris tanpa galat bila kosong (data null). Galat pembacaan dilempar sebagai `DuplicateCheckError` agar jatuh ke balasan 500 di bawah.
      // Padanan SQL: `SELECT id, company, title FROM jobs WHERE id = ? LIMIT 1`.
      const { data: job, error } = await db.from('jobs').select('id, company, title').eq('id', jobId).maybeSingle()  // ambil perusahaan dan judul terkini
      if (error) throw new DuplicateCheckError(`jobs lookup failed: ${error.message ?? error.code ?? 'unknown'}`)  // galat: DuplicateCheckError
      if (typeof job?.company === 'string' && job.company.trim()) company = job.company  // perusahaan dari tabel menggantikan
      if (typeof job?.title === 'string' && job.title.trim()) jobTitle = job.title  // judul dari tabel menggantikan
    }
    const duplicate = await findSubmittedDuplicate(db, userId, {  // cari lamaran terkirim yang sama
      jobId: jobId || null,  // id lowongan
      company,  // perusahaan
      jobTitle,  // judul
      excludeApplicationId: approval.application_id ?? null,  // lamaran milik persetujuan ini tidak dihitung
    })
    if (duplicate) {  // ada duplikat
      return { status: 409, body: { error: duplicateApplicationMessage(duplicate, company), code: ALREADY_APPLIED_CODE } }  // 409 dengan pesan dan kode
    }
    return null  // bukan duplikat
  } catch (err) {  // galat
    if (err instanceof DuplicateCheckError) {  // galat pemeriksaan database
      console.error('[duplicate-guard] pemeriksaan gagal, antrean ditolak:', err.message)  // catat di log server
      return {  // gagal tertutup: tolak kirim
        status: 500,  // status 500
        body: { error: 'Gagal memeriksa lamaran sebelumnya. Pengiriman ditolak demi keamanan.', code: 'duplicate_check_failed' },  // pesan dan kode
      }
    }
    throw err  // galat lain dilempar
  }
}
