/**
 * services/applied-status.ts: menghitung penanda "sudah dilamar" dan "sedang diproses" untuk banyak lowongan sekaligus, dipakai halaman daftar lowongan (/jobs).
 *
 * PERAN FILE
 * Halaman /jobs menampilkan sampai 200 lowongan. Untuk tiap lowongan, pengguna perlu tahu: apakah lamarannya sudah terkirim (lowongan yang sama, atau lowongan lain di perusahaan yang sama), apakah ada draf atau persetujuan yang belum selesai, dan apakah tombol "Lamar dengan AI" sebaiknya dinonaktifkan.
 * `appliedStatusForJobs` menjawab semuanya dalam satu panggilan dengan beberapa query berkelompok (bukan satu query per lowongan, jadi tidak ada masalah N+1). Aturan pencocokan SAMA dengan penjaga lamaran ganda di services/duplicate-application-guard.ts, jadi penanda di layar dan penolakan 409 `already_applied` di server tidak pernah berselisih.
 * Lowongan privat milik orang lain tidak pernah dibaca. Data pengguna (`ai_applications`, `approval_requests`) selalu disaring `user_id`.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil api/routes/jobs.ts pada POST /api/jobs/applied-status (`appliedStatusForJobs`, `cleanJobIds`, `MAX_APPLIED_STATUS_IDS`, `AppliedStatusError`): rute itu membatasi 300 id per permintaan dan membatasi laju per pengguna, lalu menjawab `{ statuses }` yang hanya berisi lowongan bertanda; galat dibalas 500 `applied_status_failed`.
 * - Memanggil: services/duplicate-application-guard.ts (membaca dan mencocokkan lamaran terkirim), services/apply-channel.ts (`classifyJobChannel`, `approvalDispatchTarget`), services/private-job-access.ts (`isJobAccessibleToUser`, `isMissingVisibilityColumnError`), tipe `GuardDb` dari services/queue-guard.ts.
 *
 * ANALOGI LARAVEL
 * Mirip query service yang memakai `whereIn` per kelompok dan eager loading (`with(...)`) untuk menghindari N+1, lalu mengubah hasilnya menjadi API Resource bertipe `JobAppliedStatus`, dikunci per id lowongan.
 *
 * DAFTAR ISI
 * - MAX_APPLIED_STATUS_IDS, CHUNK, UUID_RE: batas dan pemeriksa id.
 * - AppliedSentMarker, AppliedProgressMarker, JobAppliedStatus, AppliedStatusError, JobRow, ProgressRows: tipe data.
 * - JOB_COLS, chunks, cleanJobIds: pembantu id.
 * - loadJobs, loadDescriptions, loadProgress, stamp, guardAppliesTo: pembaca data dan pembantu.
 * - appliedStatusForJobs: fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa satu panggilan untuk banyak lowongan? Daftar /jobs memuat ratusan kartu; satu query per kartu akan lambat dan membebani database. Di sini jumlah query tetap kecil (sekitar 8) berapa pun jumlah lowongan.
 * 2. Kenapa aturannya dipakai ulang dari penjaga lamaran ganda? Satu sumber kebenaran. Penanda yang tampil dan penolakan saat Setujui memakai fungsi pencocokan yang sama, sehingga pengguna tidak melihat tombol aktif yang pasti ditolak.
 * 3. Kapan tombol Lamar diblokir? Hanya untuk lowongan atau posisi yang sama (`same_job`). Posisi berbeda di perusahaan yang sama hanya diberi penanda info (keputusan REQ-072, 4 Des 2026).
 * 4. Bagaimana lowongan privat orang lain dilindungi? `isJobAccessibleToUser` membuang lowongan privat bukan milik pengguna sebelum dihitung.
 */
// Tipe `GuardDb` (services/queue-guard.ts): antarmuka klien database minimal; `import type` berarti hanya dipakai saat pemeriksaan tipe, tidak ada kode yang dimuat.
import type { GuardDb } from './queue-guard.js'
// Dari apply-channel.ts: `classifyJobChannel` (menentukan kanal sebuah lowongan: portal biasa, email, atau LinkedIn) dan `approvalDispatchTarget` (siapa yang mengirim untuk kanal itu: worker, ekstensi, dll.).
import { approvalDispatchTarget, classifyJobChannel } from './apply-channel.js'
// Dari duplicate-application-guard.ts: `DuplicateCheckError` (galat baca database), `formatIndonesianDate` (tanggal WIB berbahasa Indonesia), `loadSentApplications` dan `loadSentJobInfo` (pembaca data), `matchSentSameJob`, `matchSentSamePosition`, `matchSentSameCompany` (pencocok murni), tipe `SentRow`.
import {
  DuplicateCheckError,  // galat saat membaca data penjaga dari database
  formatIndonesianDate,  // format tanggal WIB berbahasa Indonesia
  loadSentApplications,  // muat baris lamaran terkirim milik pengguna
  loadSentJobInfo,  // muat info lowongan terkirim
  matchSentSameCompany,  // cocokkan lowongan di perusahaan yang sama
  matchSentSameJob,  // cocokkan lowongan yang sama persis
  matchSentSamePosition,  // cocokkan posisi yang sama
  type SentRow,  // tipe baris terkirim
} from './duplicate-application-guard.js'
// Dari private-job-access.ts: `isJobAccessibleToUser(job, userId)` (lowongan publik atau privat milik pengguna sendiri) dan `isMissingVisibilityColumnError` (mengenali galat "kolom visibility belum ada" sebelum migrasi lowongan privat).
import { isJobAccessibleToUser, isMissingVisibilityColumnError } from './private-job-access.js'

// STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/applied-status-route.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
// Sebelumnya UAT-023 BEKU; dibuka atas izin Hans 4 Des 2026 (REQ-072): posisi berbeda di perusahaan sama tidak memblokir kirim (`blocks_apply` hanya true untuk `same_job`).
// Dicatat juga sebagai REQ-038 (celah 1, 2, dan 4: /jobs tidak menandai lowongan atau perusahaan yang sudah dilamar).
/**
 * Penanda "sudah dilamar" untuk daftar lowongan (/jobs). Satu panggilan untuk banyak lowongan, tanpa kueri per lowongan.
 *
 * Aturannya BUKAN aturan baru: lamaran terkirim dibaca oleh `loadSentApplications` dan dicocokkan oleh `matchSentSameJob` dan
 * `matchSentSameCompany`, fungsi yang sama yang dipakai penjaga lamaran ganda saat Setujui (409 `already_applied`). Nama
 * perusahaan dinormalkan oleh `normalizeCompanyName` yang sama, jadi "Cermati" = "Cermati.com" dan "amarbank" = "Amar Bank".
 *
 * Tiga penanda per lowongan:
 *   1. `sent.kind = 'same_job'`     : lowongan ini sudah terkirim.
 *   2. `sent.kind = 'same_company'` : lowongan lain di perusahaan yang sama sudah terkirim.
 *   3. `in_progress`                : ada draf atau persetujuan yang belum selesai untuk lowongan ini.
 *
 * `blocks_apply` = tombol "Lamar dengan AI" sebaiknya dinonaktifkan, karena drafnya pasti berujung penolakan dan kuota AI
 * sudah terpakai. Lowongan sama selalu memblokir (satu lowongan satu lamaran aktif). Perusahaan sama memblokir hanya bila
 * penjaga memang menolak kirim di kanal lowongan itu: penjaga dipasang di jalur worker dan ekstensi (`approve`,
 * `authorize-submit`), tidak di jalur email langsung dan manual (LinkedIn). Untuk kedua kanal itu penanda tetap tampil
 * sebagai peringatan, tombolnya tidak dinonaktifkan.
 *
 * Data per pengguna: semua kueri tabel milik pengguna (`ai_applications`, `approval_requests`) disaring `user_id`; lowongan
 * privat milik orang lain tidak pernah dibaca (`isJobAccessibleToUser`).
 */

// Batas 300 id per panggilan (rute juga menolak lebih dari itu dengan 400 `too_many_job_ids`). `CHUNK` berikutnya: setiap query `in(...)` dibagi per 100 id agar URL PostgREST tidak terlalu panjang.
/** Batas id lowongan per panggilan (halaman /jobs memuat paling banyak 200). */
export const MAX_APPLIED_STATUS_IDS = 300
const CHUNK = 100  // ukuran potongan id per kueri
/** `ai_applications.job_id` bertipe uuid: id lain membuat Postgres menolak seluruh kueri (22P02). */
// Regex UUID: 8-4-4-4-12 karakter heksadesimal (`[0-9a-f]`), dari awal sampai akhir (`^...$`), tidak peduli huruf besar/kecil (`i`).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * AppliedSentMarker: penanda "sudah terkirim" untuk satu lowongan. `kind`: `same_job` (lowongan atau posisi ini sudah dilamar) atau `same_company` (lowongan lain di perusahaan yang sama sudah dilamar). Sisanya: waktu kirim, label tanggal WIB, nama perusahaan, nama dan judul lowongan yang sudah dilamar (untuk `same_company`), dan id lamaran.
 */
export interface AppliedSentMarker {
  kind: 'same_job' | 'same_company'  // jenis penanda: lowongan yang sama atau perusahaan yang sama
  /** Waktu kirim (ISO), null bila tidak diketahui. */
  submitted_at: string | null
  /** Tanggal WIB berbahasa Indonesia ("29 November 2026"), kosong bila tanggal tidak terbaca. */
  date_label: string
  /** Nama perusahaan pada lowongan yang dilihat pengguna (sama dengan pesan penjaga). */
  company: string
  /** Hanya `same_company`: nama dan judul lowongan yang sudah dilamar, bila penulisannya berbeda. */
  prior_company: string | null
  prior_title: string | null  // judul lowongan yang sudah dilamar
  application_id: string  // id lamaran terkait
}

/**
 * AppliedProgressMarker: penanda "sedang diproses". `stage`: `pending_approval` (menunggu Setujui di /approvals), `ready` (sudah siap atau disetujui tetapi belum terkirim), `draft` (baru draf).
 */
export interface AppliedProgressMarker {
  /** pending_approval = menunggu Setujui di /approvals; ready = disetujui atau terisi, belum terkirim; draft = baru draf. */
  stage: 'pending_approval' | 'ready' | 'draft'
  application_id: string | null  // id lamaran (null bila belum ada)
  approval_id: string | null  // id persetujuan (null bila belum ada)
  /** Hanya `pending_approval`. */
  expires_at: string | null
}

/**
 * JobAppliedStatus: hasil per lowongan yang dikirim ke frontend: `sent`, `in_progress`, `blocks_apply` (tombol Lamar sebaiknya dinonaktifkan), dan `guard_applies` (apakah penjaga kirim berlaku pada kanal lowongan ini; null bila tidak ada lamaran terkirim).
 */
export interface JobAppliedStatus {
  sent: AppliedSentMarker | null  // penanda terkirim, atau null
  in_progress: AppliedProgressMarker | null  // penanda sedang diproses, atau null
  blocks_apply: boolean  // true bila tombol Lamar sebaiknya dinonaktifkan
  /** Penjaga kirim berlaku di kanal lowongan ini (worker atau ekstensi). null = tidak dinilai (tidak ada lamaran terkirim). */
  guard_applies: boolean | null
}

/**
 * AppliedStatusError: galat bila membaca data penanda gagal. Rute menjawab 500 `applied_status_failed`. `this.name = ...` memberi nama galat yang mudah dikenali di log.
 */
export class AppliedStatusError extends Error {
  constructor(message: string) {  // pesan galat
    super(message)  // teruskan pesan ke kelas induk `Error`
    this.name = 'AppliedStatusError'  // nama galat
  }
}

/**
 * JobRow: kolom lowongan yang diperlukan (id, judul, perusahaan, sumber, tautan, serta `visibility` dan `created_by` bila kolomnya ada). Tanda `?` = opsional, `| null` = boleh null.
 */
interface JobRow {
  id: string  // id lowongan
  title?: string | null  // judul
  company?: string | null  // perusahaan
  platform_source?: string | null  // sumber (platform)
  external_url?: string | null  // URL eksternal
  visibility?: unknown  // visibilitas (publik atau privat), bila kolom ada
  created_by?: unknown  // pembuat lowongan, bila kolom ada
}

// Tanpa `description` (bisa puluhan KB per baris): deskripsi hanya dibaca untuk lowongan yang bertanda terkirim (loadDescriptions).
const JOB_COLS = 'id, title, company, platform_source, external_url'

/**
 * chunks: membagi sebuah daftar menjadi potongan berukuran `size`. Generik `<T>` membuat fungsi ini bekerja untuk daftar apa pun. Padanan Laravel: `collect($items)->chunk($size)`.
 */
const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []  // hasil potongan
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))  // ambil tiap potongan berukuran `size`
  return out  // kembalikan potongan
}

// Urutan di bawah: bukan larik = daftar kosong; hanya string; `trim` dan huruf kecil; harus UUID; duplikat dibuang lewat `Set` sambil mempertahankan urutan masukan.
/** Id yang sah dan unik, urutan masukan dipertahankan. */
export function cleanJobIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []  // bukan larik: kosong
  const seen = new Set<string>()  // id yang sudah terlihat
  const out: string[] = []  // hasil id bersih
  for (const v of raw) {  // tiap nilai masukan
    if (typeof v !== 'string') continue  // bukan string: lewati
    const id = v.trim().toLowerCase()  // rapikan: spasi tepi dibuang, huruf kecil
    if (UUID_RE.test(id) && !seen.has(id)) {  // UUID sah dan belum terlihat
      seen.add(id)  // catat sudah terlihat
      out.push(id)  // simpan id
    }
  }
  return out  // kembalikan id bersih
}

// loadJobs: membaca baris `jobs` per 100 id. SQL: `SELECT id, title, company, platform_source, external_url, visibility, created_by FROM jobs WHERE id IN (...)`. Bila galatnya "kolom visibility belum ada" (database sebelum migrasi lowongan privat), diulang tanpa dua kolom itu.
// Galat lain dilempar sebagai `AppliedStatusError`. `res?.data ?? []` menjaga bila data null; `as JobRow[]` meyakinkan TypeScript akan bentuk datanya.
/** Baris `jobs` untuk id yang diminta, termasuk `visibility` dan `created_by` bila kolomnya ada (sebelum migrasi privat tidak ada). */
async function loadJobs(db: GuardDb, ids: readonly string[]): Promise<JobRow[]> {
  const rows: JobRow[] = []  // hasil baris lowongan
  for (const chunk of chunks(ids, CHUNK)) {  // per 100 id
    let res = await db.from('jobs').select(`${JOB_COLS}, visibility, created_by`).in('id', chunk)  // ambil kolom lowongan dan visibilitas untuk id di potongan ini
    if (res?.error && isMissingVisibilityColumnError(res.error)) res = await db.from('jobs').select(JOB_COLS).in('id', chunk)  // kolom visibilitas belum ada (sebelum migrasi): ulangi tanpa kolom itu
    if (res?.error) throw new AppliedStatusError(`jobs lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)  // galat lain: AppliedStatusError
    rows.push(...((res?.data ?? []) as JobRow[]))  // tambahkan baris
  }
  return rows  // kembalikan semua baris
}

// loadDescriptions: membaca deskripsi hanya untuk lowongan yang bertanda terkirim, per 100 id. SQL: `SELECT id, description FROM jobs WHERE id IN (...)`. Hasil berupa `Map` id ke deskripsi (kosong bila bukan string). Galat dilempar sebagai `AppliedStatusError`.
/** Deskripsi lowongan untuk klasifikasi kanal (tautan ATS atau email di dalam teks). Satu kueri per 100 id yang dibutuhkan. */
async function loadDescriptions(db: GuardDb, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()  // peta id ke deskripsi
  for (const chunk of chunks(ids, CHUNK)) {  // per 100 id
    const res = await db.from('jobs').select('id, description').in('id', chunk)  // ambil deskripsi untuk id di potongan ini
    if (res?.error) throw new AppliedStatusError(`jobs description lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)  // galat: AppliedStatusError
    for (const r of (res?.data ?? []) as Array<{ id: string; description?: string | null }>) {  // tiap baris hasil
      if (r?.id) out.set(String(r.id), typeof r.description === 'string' ? r.description : '')  // simpan deskripsi (kosong bila bukan teks)
    }
  }
  return out  // kembalikan peta
}

/**
 * ProgressRows: bentuk hasil `loadProgress`: baris draf (`ai_applications`) dan persetujuan tertunda (`approval_requests`).
 */
interface ProgressRows {
  applications: Array<{ id: string; job_id: string; status: string; created_at?: string | null; updated_at?: string | null }>  // baris draf dari `ai_applications`
  approvals: Array<{ id: string; job_id: string; application_id?: string | null; expires_at?: string | null }>  // persetujuan tertunda dari `approval_requests`
}

// loadProgress: dua query paralel (`Promise.all`) per 100 id. SQL pertama: `SELECT id, job_id, status, created_at, updated_at FROM ai_applications WHERE user_id = ? AND status IN ('draft','ready') AND job_id IN (...)`.
// SQL kedua: `SELECT id, job_id, application_id, expires_at FROM approval_requests WHERE user_id = ? AND status = 'pending' AND job_id IN (...)`. Galat salah satunya dilempar sebagai `AppliedStatusError`.
/** Draf (`draft`, `ready`) dan persetujuan `pending` milik pengguna untuk lowongan yang diminta. Dua kueri per 100 id. */
async function loadProgress(db: GuardDb, userId: string, ids: readonly string[]): Promise<ProgressRows> {
  const out: ProgressRows = { applications: [], approvals: [] }  // hasil gabungan
  for (const chunk of chunks(ids, CHUNK)) {  // per 100 id
    const [apps, approvals] = await Promise.all([  // dua kueri berjalan paralel
      db  // kueri draf
        .from('ai_applications')  // tabel lamaran
        .select('id, job_id, status, created_at, updated_at')  // kolom yang dibutuhkan
        .eq('user_id', userId)  // milik pengguna ini
        .in('status', ['draft', 'ready'])  // hanya draf dan siap
        .in('job_id', chunk),  // lowongan di potongan ini
      db  // kueri persetujuan
        .from('approval_requests')  // tabel persetujuan
        .select('id, job_id, application_id, expires_at')  // kolom yang dibutuhkan
        .eq('user_id', userId)  // milik pengguna ini
        .eq('status', 'pending')  // hanya yang masih menunggu
        .in('job_id', chunk),  // lowongan di potongan ini
    ])
    if (apps?.error) throw new AppliedStatusError(`ai_applications lookup failed: ${apps.error.message ?? apps.error.code ?? 'unknown'}`)  // galat kueri draf
    if (approvals?.error) throw new AppliedStatusError(`approval_requests lookup failed: ${approvals.error.message ?? approvals.error.code ?? 'unknown'}`)  // galat kueri persetujuan
    out.applications.push(...((apps?.data ?? []) as ProgressRows['applications']))  // tambahkan draf
    out.approvals.push(...((approvals?.data ?? []) as ProgressRows['approvals']))  // tambahkan persetujuan
  }
  return out  // kembalikan hasil
}

/**
 * stamp: waktu sebuah baris dalam milidetik: `updated_at`, cadangan `created_at`. Bukan tanggal yang terbaca = 0. Dipakai memilih draf terbaru.
 */
const stamp = (r: { created_at?: string | null; updated_at?: string | null }): number => {
  const t = Date.parse(String(r.updated_at ?? r.created_at ?? ''))  // waktu pembaruan, cadangan waktu pembuatan
  return Number.isFinite(t) ? t : 0  // tanggal terbaca: milidetik; tidak: 0
}

// guardAppliesTo: menentukan apakah penjaga kirim berlaku untuk lowongan ini. Langkah: klasifikasikan kanal lowongan (`classifyJobChannel`, memakai deskripsi untuk mencari tautan ATS atau email), cari siapa yang mengirimnya (`approvalDispatchTarget`); worker atau ekstensi = true.
// Bila klasifikasi melempar galat, hasilnya true (jawaban aman: dianggap berlaku). `as any` melepas pengecekan tipe karena bentuk lowongan di sini lebih sempit dari yang diharapkan fungsi itu.
/** Penjaga kirim berlaku bila lowongan dikerjakan worker atau ekstensi (sama dengan `approve`). Galat klasifikasi = berlaku. */
function guardAppliesTo(job: JobRow, description: string): boolean {
  try {  // coba klasifikasi kanal
    const target = approvalDispatchTarget(classifyJobChannel({ ...job, description } as any))  // kanal dan target eksekusi lowongan
    return target === 'worker' || target === 'extension'  // berlaku bila dikerjakan worker atau ekstensi
  } catch {  // galat klasifikasi
    return true  // anggap berlaku (jawaban aman)
  }
}

/**
 * appliedStatusForJobs: titik masuk: penanda sudah dilamar untuk banyak lowongan.
 *
 * Parameter: `db`, `userId`, `jobIds`, `now` (waktu sekarang ms; bawaan `Date.now()`, parameter agar tes bisa menyuntikkan waktu). Nilai kembali: `Record<id lowongan, JobAppliedStatus>` yang hanya berisi lowongan bertanda.
 * Langkah kerja:
 * 1. Bersihkan id (UUID unik, paling banyak 300). Kosong = `{}`.
 * 2. Baca paralel: lamaran terkirim pengguna, baris lowongan, dan draf plus persetujuan tertunda.
 * 3. Bila ada lamaran terkirim, baca info perusahaan dan judul lowongan-lowongan itu.
 * 4. Pilih draf terbaru per lowongan dan persetujuan tertunda yang belum kedaluwarsa dengan `expires_at` terjauh per lowongan.
 * 5. Untuk tiap lowongan yang boleh diakses pengguna: cari lamaran terkirim yang cocok (id sama, atau perusahaan dan judul sama), kalau tidak ada cari perusahaan yang sama; lalu tentukan penanda "sedang diproses" (hanya bila belum `same_job`).
 * 6. Baca deskripsi lowongan yang bertanda terkirim, tentukan `guard_applies`, dan rakit hasil dengan `blocks_apply` = true hanya untuk `same_job`.
 * Efek samping: hanya membaca database. Kalau diubah: bila `blocks_apply` juga true untuk `same_company`, posisi berbeda di perusahaan yang sama ikut terblokir (bertentangan dengan keputusan REQ-072).
 */
/**
 * Penanda sudah dilamar untuk `jobIds` milik `userId`. Hanya lowongan yang punya penanda yang ada di hasil. Melempar
 * `AppliedStatusError` atau `DuplicateCheckError` bila database gagal dibaca (pemanggil menjawab 500).
 */
export async function appliedStatusForJobs(
  db: GuardDb,  // klien database
  userId: string,  // id pengguna
  jobIds: readonly string[],  // id lowongan yang diminta
  now: number = Date.now()  // waktu sekarang (ms), bisa disuntikkan untuk tes
): Promise<Record<string, JobAppliedStatus>> {  // hasil: peta id lowongan ke status
  // `.slice(0, MAX)` memotong bila lebih dari batas; rute sudah menolak lebih dari batas, jadi ini pengaman kedua.
  const ids = cleanJobIds(jobIds).slice(0, MAX_APPLIED_STATUS_IDS)
  if (ids.length === 0) return {}  // tidak ada id sah: hasil kosong

  // Tiga pembacaan berjalan bersamaan (`Promise.all`) lalu didestruktur. `as Promise<SentRow[]>` hanya penegasan tipe.
  const [sentRows, jobs, progress] = await Promise.all([
    loadSentApplications(db, userId) as Promise<SentRow[]>,  // semua lamaran terkirim milik pengguna
    loadJobs(db, ids),  // baris lowongan yang diminta
    loadProgress(db, userId, ids),  // draf dan persetujuan tertunda untuk lowongan itu
  ])
  // Info perusahaan dan judul hanya dibaca bila ada lamaran terkirim; tanpa itu cukup `Map` kosong.
  const sentInfo = sentRows.length > 0 ? await loadSentJobInfo(db, sentRows) : new Map()

  // Per lowongan hanya satu draf yang ditampilkan: yang paling baru menurut `stamp`.
  const appByJob = new Map<string, ProgressRows['applications'][number]>()
  for (const a of progress.applications) {  // tiap draf
    const cur = appByJob.get(String(a.job_id))  // draf yang sudah tercatat untuk lowongan ini
    if (!cur || stamp(a) > stamp(cur)) appByJob.set(String(a.job_id), a)  // simpan bila belum ada atau lebih baru
  }
  // Per lowongan hanya satu persetujuan tertunda: yang `expires_at`-nya paling jauh.
  const approvalByJob = new Map<string, ProgressRows['approvals'][number]>()
  for (const a of progress.approvals) {  // tiap persetujuan tertunda
    // Persetujuan pending yang lewat `expires_at` tidak lagi menunggu apa pun (tampil "Kedaluwarsa" di /approvals).
    const exp = a.expires_at ? Date.parse(String(a.expires_at)) : Number.NaN
    if (Number.isFinite(exp) && exp <= now) continue  // sudah kedaluwarsa: lewati
    const key = String(a.job_id)  // id lowongan
    const cur = approvalByJob.get(key)  // persetujuan yang sudah tercatat
    if (!cur || Date.parse(String(a.expires_at ?? '')) > Date.parse(String(cur.expires_at ?? ''))) approvalByJob.set(key, a)  // simpan bila belum ada atau masa berlakunya lebih jauh
  }

  // `staged`: lowongan yang punya minimal satu penanda, ditahan dulu sebelum deskripsinya dibaca.
  const staged: Array<{ job: JobRow; jobId: string; sent: AppliedSentMarker | null; inProgress: AppliedProgressMarker | null }> = []
  for (const job of jobs) {  // tiap lowongan
    // Lowongan privat milik pengguna lain (atau baris tanpa id) dilewati.
    if (!job?.id || !isJobAccessibleToUser(job, userId)) continue
    const jobId = String(job.id).toLowerCase()  // id lowongan dalam huruf kecil
    const company = typeof job.company === 'string' ? job.company : ''  // nama perusahaan

    let sent: AppliedSentMarker | null = null  // penanda terkirim
    // Dicari dulu berdasarkan id lowongan, lalu (bila belum ketemu, operator `??`) berdasarkan perusahaan dan judul yang sama di baris lowongan lain (mis. lowongan yang sama ter-scrape dua kali).
    const sameJob = matchSentSameJob(sentRows, jobId) ?? matchSentSamePosition(sentRows, sentInfo, company, job.title)
    if (sameJob) {  // lowongan atau posisi yang sama pernah dilamar
      sent = {  // penanda same_job
        kind: 'same_job',  // jenis penanda
        submitted_at: sameJob.submittedAt,  // waktu kirim
        date_label: formatIndonesianDate(sameJob.submittedAt),  // tanggal berbahasa Indonesia
        company,  // perusahaan
        prior_company: null,  // tanpa perusahaan lama
        prior_title: null,  // tanpa judul lama
        application_id: sameJob.applicationId,  // id lamaran terkait
      }
    } else {  // bukan lowongan yang sama
      // Bila bukan lowongan yang sama, cari lamaran terkirim ke perusahaan yang sama untuk penanda informatif.
      const sameCompany = matchSentSameCompany(sentRows, sentInfo, company)
      if (sameCompany) {  // ada lamaran ke perusahaan yang sama
        sent = {  // penanda same_company
          kind: 'same_company',  // jenis penanda
          submitted_at: sameCompany.submittedAt,  // waktu kirim
          date_label: formatIndonesianDate(sameCompany.submittedAt),  // tanggal berbahasa Indonesia
          company,  // perusahaan
          prior_company: sameCompany.company,  // perusahaan pada lamaran lama
          prior_title: sameCompany.jobTitle,  // judul pada lamaran lama
          application_id: sameCompany.applicationId,  // id lamaran terkait
        }
      }
    }

    // Penanda "sedang diproses": persetujuan tertunda menang atas draf; bila hanya ada draf, tahapnya `ready` atau `draft` menurut statusnya. Tidak ditampilkan bila lowongan sudah terkirim.
    // Lowongan yang sudah terkirim tidak "sedang diproses" lagi; sisa draf lama tidak ditampilkan.
    let inProgress: AppliedProgressMarker | null = null
    if (sent?.kind !== 'same_job') {  // bukan same_job: periksa progres
      const approval = approvalByJob.get(jobId)  // persetujuan tertunda untuk lowongan ini
      const app = appByJob.get(jobId)  // draf untuk lowongan ini
      if (approval) {  // ada persetujuan tertunda: menang atas draf
        inProgress = {  // penanda menunggu persetujuan
          stage: 'pending_approval',  // tahap
          application_id: approval.application_id ? String(approval.application_id) : app ? String(app.id) : null,  // id lamaran: dari persetujuan, atau dari draf
          approval_id: String(approval.id),  // id persetujuan
          expires_at: approval.expires_at ?? null,  // batas waktu persetujuan
        }
      } else if (app) {  // hanya ada draf
        inProgress = {  // penanda draf
          stage: app.status === 'ready' ? 'ready' : 'draft',  // tahap ready bila statusnya ready; selain itu draft
          application_id: String(app.id),  // id lamaran
          approval_id: null,  // tanpa persetujuan
          expires_at: null,  // tanpa batas waktu
        }
      }
    }

    if (sent || inProgress) staged.push({ job, jobId, sent, inProgress })  // simpan bila ada penanda
  }

  // Deskripsi dibaca hanya untuk lowongan yang punya `sent` (deskripsi bisa puluhan KB per baris).
  const descriptions = await loadDescriptions(db, staged.filter((r) => r.sent).map((r) => r.jobId))
  const result: Record<string, JobAppliedStatus> = {}  // hasil per lowongan
  for (const { job, jobId, sent, inProgress } of staged) {  // tiap lowongan yang punya penanda
    const guardApplies = sent ? guardAppliesTo(job, descriptions.get(jobId) ?? '') : null  // penjaga berlaku hanya bila ada lamaran terkirim
    // Perakitan hasil per lowongan: `blocks_apply` hanya true untuk `same_job`; `guard_applies` dihitung hanya bila ada lamaran terkirim (kalau tidak, null).
    // STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
    // Hanya lowongan/posisi yang sama (`same_job`) yang memblokir tombol Lamar; posisi lain di perusahaan sama tampil sebagai info saja.
    result[jobId] = {
      sent,  // penanda terkirim
      in_progress: inProgress,  // penanda sedang diproses
      blocks_apply: sent?.kind === 'same_job',  // memblokir tombol Lamar hanya untuk same_job
      guard_applies: guardApplies,  // apakah penjaga berlaku
    }
  }
  return result  // kembalikan hasil
}

// Ekspor ulang supaya pemanggil (api/routes/jobs.ts) bisa menangkap kedua jenis galat dari satu impor.
export { DuplicateCheckError }
