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
  DuplicateCheckError,
  formatIndonesianDate,
  loadSentApplications,
  loadSentJobInfo,
  matchSentSameCompany,
  matchSentSameJob,
  matchSentSamePosition,
  type SentRow,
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
const CHUNK = 100
/** `ai_applications.job_id` bertipe uuid: id lain membuat Postgres menolak seluruh kueri (22P02). */
// Regex UUID: 8-4-4-4-12 karakter heksadesimal (`[0-9a-f]`), dari awal sampai akhir (`^...$`), tidak peduli huruf besar/kecil (`i`).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * AppliedSentMarker: penanda "sudah terkirim" untuk satu lowongan. `kind`: `same_job` (lowongan atau posisi ini sudah dilamar) atau `same_company` (lowongan lain di perusahaan yang sama sudah dilamar). Sisanya: waktu kirim, label tanggal WIB, nama perusahaan, nama dan judul lowongan yang sudah dilamar (untuk `same_company`), dan id lamaran.
 */
export interface AppliedSentMarker {
  kind: 'same_job' | 'same_company'
  /** Waktu kirim (ISO), null bila tidak diketahui. */
  submitted_at: string | null
  /** Tanggal WIB berbahasa Indonesia ("29 November 2026"), kosong bila tanggal tidak terbaca. */
  date_label: string
  /** Nama perusahaan pada lowongan yang dilihat pengguna (sama dengan pesan penjaga). */
  company: string
  /** Hanya `same_company`: nama dan judul lowongan yang sudah dilamar, bila penulisannya berbeda. */
  prior_company: string | null
  prior_title: string | null
  application_id: string
}

/**
 * AppliedProgressMarker: penanda "sedang diproses". `stage`: `pending_approval` (menunggu Setujui di /approvals), `ready` (sudah siap atau disetujui tetapi belum terkirim), `draft` (baru draf).
 */
export interface AppliedProgressMarker {
  /** pending_approval = menunggu Setujui di /approvals; ready = disetujui atau terisi, belum terkirim; draft = baru draf. */
  stage: 'pending_approval' | 'ready' | 'draft'
  application_id: string | null
  approval_id: string | null
  /** Hanya `pending_approval`. */
  expires_at: string | null
}

/**
 * JobAppliedStatus: hasil per lowongan yang dikirim ke frontend: `sent`, `in_progress`, `blocks_apply` (tombol Lamar sebaiknya dinonaktifkan), dan `guard_applies` (apakah penjaga kirim berlaku pada kanal lowongan ini; null bila tidak ada lamaran terkirim).
 */
export interface JobAppliedStatus {
  sent: AppliedSentMarker | null
  in_progress: AppliedProgressMarker | null
  blocks_apply: boolean
  /** Penjaga kirim berlaku di kanal lowongan ini (worker atau ekstensi). null = tidak dinilai (tidak ada lamaran terkirim). */
  guard_applies: boolean | null
}

/**
 * AppliedStatusError: galat bila membaca data penanda gagal. Rute menjawab 500 `applied_status_failed`. `this.name = ...` memberi nama galat yang mudah dikenali di log.
 */
export class AppliedStatusError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AppliedStatusError'
  }
}

/**
 * JobRow: kolom lowongan yang diperlukan (id, judul, perusahaan, sumber, tautan, serta `visibility` dan `created_by` bila kolomnya ada). Tanda `?` = opsional, `| null` = boleh null.
 */
interface JobRow {
  id: string
  title?: string | null
  company?: string | null
  platform_source?: string | null
  external_url?: string | null
  visibility?: unknown
  created_by?: unknown
}

// Tanpa `description` (bisa puluhan KB per baris): deskripsi hanya dibaca untuk lowongan yang bertanda terkirim (loadDescriptions).
const JOB_COLS = 'id, title, company, platform_source, external_url'

/**
 * chunks: membagi sebuah daftar menjadi potongan berukuran `size`. Generik `<T>` membuat fungsi ini bekerja untuk daftar apa pun. Padanan Laravel: `collect($items)->chunk($size)`.
 */
const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

// Urutan di bawah: bukan larik = daftar kosong; hanya string; `trim` dan huruf kecil; harus UUID; duplikat dibuang lewat `Set` sambil mempertahankan urutan masukan.
/** Id yang sah dan unik, urutan masukan dipertahankan. */
export function cleanJobIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string') continue
    const id = v.trim().toLowerCase()
    if (UUID_RE.test(id) && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

// loadJobs: membaca baris `jobs` per 100 id. SQL: `SELECT id, title, company, platform_source, external_url, visibility, created_by FROM jobs WHERE id IN (...)`. Bila galatnya "kolom visibility belum ada" (database sebelum migrasi lowongan privat), diulang tanpa dua kolom itu.
// Galat lain dilempar sebagai `AppliedStatusError`. `res?.data ?? []` menjaga bila data null; `as JobRow[]` meyakinkan TypeScript akan bentuk datanya.
/** Baris `jobs` untuk id yang diminta, termasuk `visibility` dan `created_by` bila kolomnya ada (sebelum migrasi privat tidak ada). */
async function loadJobs(db: GuardDb, ids: readonly string[]): Promise<JobRow[]> {
  const rows: JobRow[] = []
  for (const chunk of chunks(ids, CHUNK)) {
    let res = await db.from('jobs').select(`${JOB_COLS}, visibility, created_by`).in('id', chunk)
    if (res?.error && isMissingVisibilityColumnError(res.error)) res = await db.from('jobs').select(JOB_COLS).in('id', chunk)
    if (res?.error) throw new AppliedStatusError(`jobs lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)
    rows.push(...((res?.data ?? []) as JobRow[]))
  }
  return rows
}

// loadDescriptions: membaca deskripsi hanya untuk lowongan yang bertanda terkirim, per 100 id. SQL: `SELECT id, description FROM jobs WHERE id IN (...)`. Hasil berupa `Map` id ke deskripsi (kosong bila bukan string). Galat dilempar sebagai `AppliedStatusError`.
/** Deskripsi lowongan untuk klasifikasi kanal (tautan ATS atau email di dalam teks). Satu kueri per 100 id yang dibutuhkan. */
async function loadDescriptions(db: GuardDb, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const chunk of chunks(ids, CHUNK)) {
    const res = await db.from('jobs').select('id, description').in('id', chunk)
    if (res?.error) throw new AppliedStatusError(`jobs description lookup failed: ${res.error.message ?? res.error.code ?? 'unknown'}`)
    for (const r of (res?.data ?? []) as Array<{ id: string; description?: string | null }>) {
      if (r?.id) out.set(String(r.id), typeof r.description === 'string' ? r.description : '')
    }
  }
  return out
}

/**
 * ProgressRows: bentuk hasil `loadProgress`: baris draf (`ai_applications`) dan persetujuan tertunda (`approval_requests`).
 */
interface ProgressRows {
  applications: Array<{ id: string; job_id: string; status: string; created_at?: string | null; updated_at?: string | null }>
  approvals: Array<{ id: string; job_id: string; application_id?: string | null; expires_at?: string | null }>
}

// loadProgress: dua query paralel (`Promise.all`) per 100 id. SQL pertama: `SELECT id, job_id, status, created_at, updated_at FROM ai_applications WHERE user_id = ? AND status IN ('draft','ready') AND job_id IN (...)`.
// SQL kedua: `SELECT id, job_id, application_id, expires_at FROM approval_requests WHERE user_id = ? AND status = 'pending' AND job_id IN (...)`. Galat salah satunya dilempar sebagai `AppliedStatusError`.
/** Draf (`draft`, `ready`) dan persetujuan `pending` milik pengguna untuk lowongan yang diminta. Dua kueri per 100 id. */
async function loadProgress(db: GuardDb, userId: string, ids: readonly string[]): Promise<ProgressRows> {
  const out: ProgressRows = { applications: [], approvals: [] }
  for (const chunk of chunks(ids, CHUNK)) {
    const [apps, approvals] = await Promise.all([
      db
        .from('ai_applications')
        .select('id, job_id, status, created_at, updated_at')
        .eq('user_id', userId)
        .in('status', ['draft', 'ready'])
        .in('job_id', chunk),
      db
        .from('approval_requests')
        .select('id, job_id, application_id, expires_at')
        .eq('user_id', userId)
        .eq('status', 'pending')
        .in('job_id', chunk),
    ])
    if (apps?.error) throw new AppliedStatusError(`ai_applications lookup failed: ${apps.error.message ?? apps.error.code ?? 'unknown'}`)
    if (approvals?.error) throw new AppliedStatusError(`approval_requests lookup failed: ${approvals.error.message ?? approvals.error.code ?? 'unknown'}`)
    out.applications.push(...((apps?.data ?? []) as ProgressRows['applications']))
    out.approvals.push(...((approvals?.data ?? []) as ProgressRows['approvals']))
  }
  return out
}

/**
 * stamp: waktu sebuah baris dalam milidetik: `updated_at`, cadangan `created_at`. Bukan tanggal yang terbaca = 0. Dipakai memilih draf terbaru.
 */
const stamp = (r: { created_at?: string | null; updated_at?: string | null }): number => {
  const t = Date.parse(String(r.updated_at ?? r.created_at ?? ''))
  return Number.isFinite(t) ? t : 0
}

// guardAppliesTo: menentukan apakah penjaga kirim berlaku untuk lowongan ini. Langkah: klasifikasikan kanal lowongan (`classifyJobChannel`, memakai deskripsi untuk mencari tautan ATS atau email), cari siapa yang mengirimnya (`approvalDispatchTarget`); worker atau ekstensi = true.
// Bila klasifikasi melempar galat, hasilnya true (jawaban aman: dianggap berlaku). `as any` melepas pengecekan tipe karena bentuk lowongan di sini lebih sempit dari yang diharapkan fungsi itu.
/** Penjaga kirim berlaku bila lowongan dikerjakan worker atau ekstensi (sama dengan `approve`). Galat klasifikasi = berlaku. */
function guardAppliesTo(job: JobRow, description: string): boolean {
  try {
    const target = approvalDispatchTarget(classifyJobChannel({ ...job, description } as any))
    return target === 'worker' || target === 'extension'
  } catch {
    return true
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
  db: GuardDb,
  userId: string,
  jobIds: readonly string[],
  now: number = Date.now()
): Promise<Record<string, JobAppliedStatus>> {
  // `.slice(0, MAX)` memotong bila lebih dari batas; rute sudah menolak lebih dari batas, jadi ini pengaman kedua.
  const ids = cleanJobIds(jobIds).slice(0, MAX_APPLIED_STATUS_IDS)
  if (ids.length === 0) return {}

  // Tiga pembacaan berjalan bersamaan (`Promise.all`) lalu didestruktur. `as Promise<SentRow[]>` hanya penegasan tipe.
  const [sentRows, jobs, progress] = await Promise.all([
    loadSentApplications(db, userId) as Promise<SentRow[]>,
    loadJobs(db, ids),
    loadProgress(db, userId, ids),
  ])
  // Info perusahaan dan judul hanya dibaca bila ada lamaran terkirim; tanpa itu cukup `Map` kosong.
  const sentInfo = sentRows.length > 0 ? await loadSentJobInfo(db, sentRows) : new Map()

  // Per lowongan hanya satu draf yang ditampilkan: yang paling baru menurut `stamp`.
  const appByJob = new Map<string, ProgressRows['applications'][number]>()
  for (const a of progress.applications) {
    const cur = appByJob.get(String(a.job_id))
    if (!cur || stamp(a) > stamp(cur)) appByJob.set(String(a.job_id), a)
  }
  // Per lowongan hanya satu persetujuan tertunda: yang `expires_at`-nya paling jauh.
  const approvalByJob = new Map<string, ProgressRows['approvals'][number]>()
  for (const a of progress.approvals) {
    // Persetujuan pending yang lewat `expires_at` tidak lagi menunggu apa pun (tampil "Kedaluwarsa" di /approvals).
    const exp = a.expires_at ? Date.parse(String(a.expires_at)) : Number.NaN
    if (Number.isFinite(exp) && exp <= now) continue
    const key = String(a.job_id)
    const cur = approvalByJob.get(key)
    if (!cur || Date.parse(String(a.expires_at ?? '')) > Date.parse(String(cur.expires_at ?? ''))) approvalByJob.set(key, a)
  }

  // `staged`: lowongan yang punya minimal satu penanda, ditahan dulu sebelum deskripsinya dibaca.
  const staged: Array<{ job: JobRow; jobId: string; sent: AppliedSentMarker | null; inProgress: AppliedProgressMarker | null }> = []
  for (const job of jobs) {
    // Lowongan privat milik pengguna lain (atau baris tanpa id) dilewati.
    if (!job?.id || !isJobAccessibleToUser(job, userId)) continue
    const jobId = String(job.id).toLowerCase()
    const company = typeof job.company === 'string' ? job.company : ''

    let sent: AppliedSentMarker | null = null
    // Dicari dulu berdasarkan id lowongan, lalu (bila belum ketemu, operator `??`) berdasarkan perusahaan dan judul yang sama di baris lowongan lain (mis. lowongan yang sama ter-scrape dua kali).
    const sameJob = matchSentSameJob(sentRows, jobId) ?? matchSentSamePosition(sentRows, sentInfo, company, job.title)
    if (sameJob) {
      sent = {
        kind: 'same_job',
        submitted_at: sameJob.submittedAt,
        date_label: formatIndonesianDate(sameJob.submittedAt),
        company,
        prior_company: null,
        prior_title: null,
        application_id: sameJob.applicationId,
      }
    } else {
      // Bila bukan lowongan yang sama, cari lamaran terkirim ke perusahaan yang sama untuk penanda informatif.
      const sameCompany = matchSentSameCompany(sentRows, sentInfo, company)
      if (sameCompany) {
        sent = {
          kind: 'same_company',
          submitted_at: sameCompany.submittedAt,
          date_label: formatIndonesianDate(sameCompany.submittedAt),
          company,
          prior_company: sameCompany.company,
          prior_title: sameCompany.jobTitle,
          application_id: sameCompany.applicationId,
        }
      }
    }

    // Penanda "sedang diproses": persetujuan tertunda menang atas draf; bila hanya ada draf, tahapnya `ready` atau `draft` menurut statusnya. Tidak ditampilkan bila lowongan sudah terkirim.
    // Lowongan yang sudah terkirim tidak "sedang diproses" lagi; sisa draf lama tidak ditampilkan.
    let inProgress: AppliedProgressMarker | null = null
    if (sent?.kind !== 'same_job') {
      const approval = approvalByJob.get(jobId)
      const app = appByJob.get(jobId)
      if (approval) {
        inProgress = {
          stage: 'pending_approval',
          application_id: approval.application_id ? String(approval.application_id) : app ? String(app.id) : null,
          approval_id: String(approval.id),
          expires_at: approval.expires_at ?? null,
        }
      } else if (app) {
        inProgress = {
          stage: app.status === 'ready' ? 'ready' : 'draft',
          application_id: String(app.id),
          approval_id: null,
          expires_at: null,
        }
      }
    }

    if (sent || inProgress) staged.push({ job, jobId, sent, inProgress })
  }

  // Deskripsi dibaca hanya untuk lowongan yang punya `sent` (deskripsi bisa puluhan KB per baris).
  const descriptions = await loadDescriptions(db, staged.filter((r) => r.sent).map((r) => r.jobId))
  const result: Record<string, JobAppliedStatus> = {}
  for (const { job, jobId, sent, inProgress } of staged) {
    const guardApplies = sent ? guardAppliesTo(job, descriptions.get(jobId) ?? '') : null
    // Perakitan hasil per lowongan: `blocks_apply` hanya true untuk `same_job`; `guard_applies` dihitung hanya bila ada lamaran terkirim (kalau tidak, null).
    // STATUS UAT-065: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/applied-status.test.ts, tests/integration/applied-status.test.ts) | E2E BELUM
    // Hanya lowongan/posisi yang sama (`same_job`) yang memblokir tombol Lamar; posisi lain di perusahaan sama tampil sebagai info saja.
    result[jobId] = {
      sent,
      in_progress: inProgress,
      blocks_apply: sent?.kind === 'same_job',
      guard_applies: guardApplies,
    }
  }
  return result
}

// Ekspor ulang supaya pemanggil (api/routes/jobs.ts) bisa menangkap kedua jenis galat dari satu impor.
export { DuplicateCheckError }
