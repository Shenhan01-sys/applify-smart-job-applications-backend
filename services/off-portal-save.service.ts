/**
 * ============================================================================
 * off-portal-save.service.ts : menyimpan lowongan "off-portal" sebagai lowongan
 * PRIVAT milik satu pengguna ke tabel `jobs`
 * ============================================================================
 *
 * PERAN FILE
 * "Off-portal" artinya lowongan yang tidak berasal dari portal kerja yang
 * di-scrape Applify (JobStreet, Glints, dst), melainkan dari poster, caption
 * media sosial, atau tautan yang ditempel pengguna. Setelah backend mengurai
 * input itu menjadi kandidat lowongan (off-portal-ingest.service.ts), pengguna
 * memilih kandidat yang mau disimpan. File ini yang menulis kandidat terpilih
 * ke tabel `jobs` dengan `visibility = 'private'` dan `created_by = id pengguna`,
 * sehingga lowongan itu hanya milik pengguna tersebut dan tidak muncul untuk
 * pengguna lain.
 *
 * POSISI DI ALUR APPLIFY
 * - Pemanggil langsung: route `POST /api/jobs/off-portal/save`
 *   (api/routes/jobs.ts, fungsi jobRoutes, sekitar baris 365-386). Route itu
 *   mengecek login (401), membatasi laju (429), memanggil
 *   savePrivateOffPortalJobs(db, userId, body.jobs, now), lalu memetakan hasil:
 *   409 bila 'private_jobs_limit_reached', 400 bila 'invalid_items', dan 200
 *   (termasuk saat `migrationRequired`) untuk selebihnya.
 * - Frontend memanggil route itu lewat applify-smart-job-applications/src/
 *   services/automationApi.ts (sesudah pratinjau hasil
 *   `POST /api/jobs/off-portal/parse`).
 * - File ini memanggil: apply-channel.ts (isPublicHttpUrl, isSocialPostUrl),
 *   email-address.ts (isValidApplyEmail), dan off-portal-ingest.service.ts
 *   (konstanta batas + buildPublicationFingerprint). Database diakses lewat
 *   klien Supabase yang diterima sebagai argumen (`db`).
 * - Siapa yang boleh MELIHAT baris privat diatur di database: kebijakan RLS
 *   (Row Level Security Postgres) di migrasi privat hanya mengizinkan SELECT
 *   baris `visibility = 'public'` atau baris private milik `auth.uid()` sendiri.
 *
 * ANALOGI LARAVEL / MYSQL
 * Mirip method `store()` di sebuah Controller yang memakai
 * `Job::firstOrCreate(['created_by' => $user->id, 'publication_fingerprint' => $fp], [...])`
 * di dalam perulangan: cek dulu apakah baris sudah ada, kalau belum buat baru.
 * Kolom `visibility='private'` mirip global scope "hanya milik user ini".
 * Pengecekan kolom (checkPrivateJobsSchemaReady) mirip memeriksa apakah
 * `php artisan migrate` sudah dijalankan sebelum memakai kolom baru.
 *
 * DAFTAR ISI
 * - MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER, PRIVATE_JOBS_LIMIT_MESSAGE,
 *   PRIVATE_JOBS_MIGRATION_FILE, PRIVATE_JOBS_MIGRATION_MESSAGE : batas + pesan
 * - PRIVATE_COLUMNS, MISSING_PRIVATE_COLUMN_RE : daftar kolom migrasi + pola galat
 * - SaveOffPortalJobItemInput / SavedOffPortalJobRow / SaveOffPortalResult : tipe
 * - isMissingPrivateColumnError()   : apakah galat DB artinya "kolom belum ada"
 * - normalizeSourceType()           : jaga sourceType hanya salah satu dari 3 nilai
 * - inferJobType() / inferWorkplaceType() : tebak jenis kerja dan lokasi kerja
 * - isUuid()                        : cek format UUID
 * - checkPrivateJobsSchemaReady()   : cek migrasi sudah dijalankan
 * - savePrivateOffPortalJobs()      : fungsi utama (validasi -> cek duplikat -> insert)
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kalau pengguna menekan Simpan dua kali, apakah lowongan jadi dobel?
 * J: Tidak. Tiap kandidat punya `publication_fingerprint` (hash SHA-256 dari
 *    judul + perusahaan + tautan + email + awal deskripsi). Sebelum insert,
 *    kode mencari baris milik pengguna yang sama dengan fingerprint yang sama;
 *    bila ada, baris lama dikembalikan dengan `alreadySaved: true`. Permintaan
 *    yang benar-benar bersamaan ditangkap oleh galat unik Postgres 23505.
 * T: Kenapa tidak langsung melempar error 500 kalau migrasi belum dijalankan?
 * J: Supaya aplikasi tidak rusak di lingkungan yang skema DB-nya belum
 *    diperbarui. Fungsi mengembalikan `migrationRequired: true` dengan pesan
 *    jelas, dan tidak pernah menyimpan lowongan sebagai lowongan publik.
 * T: Bagaimana mencegah satu akun memenuhi tabel jobs?
 * J: Ada batas 200 lowongan privat per pengguna. Dihitung dengan COUNT sebelum
 *    insert; bila gagal menghitung, simpan tetap lanjut (batas ini
 *    perlindungan tambahan, bukan syarat kebenaran data).
 * T: Mengapa tautan Instagram/X tidak dijadikan tautan lamaran?
 * J: Tautan postingan media sosial bukan formulir lamaran, jadi dibuang dari
 *    `applyUrl` (isSocialPostUrl). Lowongan tetap tersimpan tanpa tautan itu.
 */
// Modul bawaan Node.js untuk kriptografi. Di file ini hanya dipakai
// crypto.randomUUID() untuk membuat id kelompok sumber cadangan.
import crypto from 'node:crypto'
// Hanya TIPE klien Supabase (`import type` dihapus saat kompilasi, tidak ada
// kode yang ikut terbawa). Supabase = Postgres + API; klien ini dipakai seperti
// query builder Laravel: db.from('jobs').select(...).eq(...).
import type { SupabaseClient } from '@supabase/supabase-js'
// isPublicHttpUrl: tautan http(s) yang publik dan aman (bukan IP lokal,
// bukan localhost, tanpa user:password). isSocialPostUrl: apakah tautan
// postingan media sosial (Instagram, X, Facebook, dst).
import { isPublicHttpUrl, isSocialPostUrl } from './apply-channel.js'
// isValidApplyEmail: validasi format alamat email rekruter (regex + batas panjang).
import { isValidApplyEmail } from './email-address.js'
// Dari file parser off-portal: batas jumlah kandidat dan panjang teks, pembuat
// fingerprint penerbitan (hash untuk deteksi duplikat), dan tipe sumber
// ('off_portal_poster' | 'off_portal_caption' | 'off_portal_link').
import {
  MAX_OFF_PORTAL_CANDIDATES,  // batas jumlah kandidat per penyimpanan
  MAX_OFF_PORTAL_TEXT_CHARS,  // batas panjang teks sumber
  buildPublicationFingerprint,  // fungsi sidik jari publikasi, dipakai untuk mendeteksi duplikat
  type OffPortalSourceType,  // tipe sumber: poster, teks keterangan, atau tautan
} from './off-portal-ingest.service.js'  // modul ingest off-portal

/**
 * Penyimpanan lowongan privat off-portal milik pengguna (`POST /api/jobs/off-portal/save`).
 *
 * Aturan keamanan & migrasi (Gelombang 3):
 *   - Hanya menulis ke tabel `jobs` apabila seluruh kolom dari `DRAFT_2026-11-26_private_offportal_jobs.sql`
 *     (`created_by`, `visibility`, `source_type`, `source_group_id`, `publication_fingerprint`) sudah ada.
 *   - Bila kolom belum ada di database, TIDAK pernah menyimpan sebagai lowongan publik dan TIDAK melempar error 500;
 *     mengembalikan `{ saved: false, migrationRequired: true, code: 'private_jobs_migration_required', message, jobs: [] }`.
 *   - Idempoten per `(created_by, publication_fingerprint)`: klik simpan ulang mengembalikan baris lama (`alreadySaved: true`).
 */

// Batas jumlah lowongan privat per pengguna. Kalau diubah: angka lebih kecil
// membuat pengguna lebih cepat kena 409 'private_jobs_limit_reached'; angka
// lebih besar memberi ruang lebih banyak di tabel jobs untuk satu akun.
/** Batas lowongan privat per pengguna (mencegah tabel jobs dipenuhi satu akun). */
export const MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER = 200
// Pesan galat (bahasa Indonesia, ditampilkan ke pengguna) saat batas tercapai.
// Memakai template literal (tanda ` ) agar angka batas ikut tertulis.
export const PRIVATE_JOBS_LIMIT_MESSAGE = `Daftar lowongan pribadi sudah mencapai batas ${MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER}. Hapus lowongan yang tidak dipakai sebelum menyimpan yang baru.`

// Nama berkas migrasi SQL yang menambah kolom privat ke tabel jobs. Hanya
// dipakai sebagai informasi di pesan; berkasnya sendiri tidak dijalankan di sini.
export const PRIVATE_JOBS_MIGRATION_FILE = 'DRAFT_2026-11-26_private_offportal_jobs.sql'
// Pesan untuk pengguna bila migrasi belum dijalankan di database.
export const PRIVATE_JOBS_MIGRATION_MESSAGE =
  'Penyimpanan lowongan pribadi belum aktif di database karena migrasi DRAFT_2026-11-26_private_offportal_jobs.sql belum dijalankan. Pratinjau tetap bisa dibaca, tetapi lowongan belum disimpan ke daftar.'  // pesan bila migrasi database untuk lowongan pribadi belum dijalankan

// Daftar kolom yang ditambahkan migrasi privat. Dipakai sebagai argumen
// select(...) untuk menguji apakah semua kolom itu ada (lihat
// checkPrivateJobsSchemaReady). Padanan SQL:
// SELECT id, created_by, visibility, source_type, source_group_id, publication_fingerprint FROM jobs LIMIT 1
const PRIVATE_COLUMNS = 'id, created_by, visibility, source_type, source_group_id, publication_fingerprint'
// Pola regex (flag `i` = tidak peka huruf besar-kecil) untuk mengenali pesan
// galat "kolom tidak ada". Alternatifnya dipisah tanda `|` (atau):
// nama kolom migrasi; PGRST204 = kode PostgREST "kolom tidak ditemukan di
// schema cache"; 42703 = kode Postgres undefined_column; frasa "does not exist"
// dan "schema cache" dari pesan galat. Catatan: pola ini cukup longgar, galat
// apa pun yang menyebut salah satu nama kolom itu akan dianggap "migrasi belum ada".
const MISSING_PRIVATE_COLUMN_RE =
  /created_by|visibility|source_type|source_group_id|publication_fingerprint|PGRST204|42703|does not exist|schema cache/i  // nama kolom yang menandakan kolom lowongan pribadi belum ada di database

// Bentuk satu kandidat lowongan yang dikirim klien di `body.jobs`. Semua field
// bertipe `unknown` dan opsional (`?`) karena isi JSON dari klien tidak bisa
// dipercaya; tiap field diperiksa tipenya di savePrivateOffPortalJobs.
export interface SaveOffPortalJobItemInput {
  title?: unknown  // judul lowongan
  company?: unknown  // nama perusahaan
  location?: unknown  // lokasi
  description?: unknown  // deskripsi
  sourceType?: unknown  // jenis sumber
  sourceGroupId?: unknown  // ID kelompok sumber (satu unggahan atau satu teks)
  publicationFingerprint?: unknown  // sidik jari publikasi untuk mendeteksi duplikat
  applyUrl?: unknown  // tautan melamar
  applyEmail?: unknown  // email melamar
  whatsappUrl?: unknown  // tautan WhatsApp melamar
}

// Bentuk satu baris tabel `jobs` yang dikembalikan ke klien setelah disimpan
// (hanya field yang dipakai). `alreadySaved` bernilai true bila baris itu sudah
// ada sebelumnya (duplikat), false bila baru saja dibuat.
export interface SavedOffPortalJobRow {
  id: string  // ID baris jobs
  title: string  // judul
  company: string  // perusahaan
  location: string  // lokasi
  type: string  // jenis pekerjaan (full-time, magang, dan sebagainya)
  workplace_type: string | null  // tipe tempat kerja: remote, hybrid, on-site, atau kosong
  description: string  // deskripsi
  platform_source: string  // sumber platform
  external_url: string | null  // tautan melamar
  status: string  // status lowongan
  posted_at: string | null  // tanggal terbit
  created_by: string  // ID pemilik lowongan
  visibility: 'private'  // lowongan pribadi, hanya terlihat oleh pemiliknya
  source_type: OffPortalSourceType  // tipe sumber
  source_group_id: string  // ID kelompok sumber
  publication_fingerprint: string  // sidik jari publikasi
  alreadySaved?: boolean  // true bila lowongan sudah tersimpan sebelumnya
}

// Bentuk hasil savePrivateOffPortalJobs yang dikirim route sebagai respons:
// - saved             : true bila minimal satu lowongan (baru atau lama) dikembalikan
// - migrationRequired : true bila kolom migrasi belum ada di database
// - code              : penanda galat untuk frontend (undefined bila sukses)
// - message           : kalimat untuk pengguna
// - insertedCount     : jumlah baris baru; duplicateCount: jumlah yang sudah ada
// - jobs              : baris-baris hasil
export interface SaveOffPortalResult {
  saved: boolean  // true bila ada lowongan yang tersimpan
  migrationRequired: boolean  // true bila migrasi database belum dijalankan
  code?: 'private_jobs_migration_required' | 'private_jobs_limit_reached' | 'invalid_items'  // kode alasan gagal
  message: string  // pesan untuk pengguna
  insertedCount: number  // jumlah lowongan baru yang disimpan
  duplicateCount: number  // jumlah lowongan yang sudah ada sebelumnya
  jobs: SavedOffPortalJobRow[]  // daftar lowongan hasil
}

/**
 * Menentukan apakah galat dari Supabase/Postgres menandakan kolom migrasi
 * privat belum ada di tabel `jobs`.
 *
 * @param error Objek galat dari klien Supabase (bisa null/undefined, bertipe any).
 * @returns true bila kodenya '42703' atau 'PGRST204', atau pesannya cocok
 *          dengan MISSING_PRIVATE_COLUMN_RE.
 *
 * Efek samping: tidak ada. Kalau diubah: pemeriksaan yang terlalu longgar
 * membuat galat lain disalahartikan sebagai "migrasi belum ada" (pengguna
 * melihat pesan migrasi, bukan 500); yang terlalu ketat membuat DB lama
 * memunculkan 500.
 */
function isMissingPrivateColumnError(error: any): boolean {
  // Tanpa galat berarti bukan masalah kolom
  if (!error) return false
  // Kode galat
  const code = String(error.code ?? '')
  // Pesan galat
  const msg = String(error.message ?? error.details ?? '')
  // Kolom tidak ada bila kode 42703 (Postgres) atau PGRST204 (PostgREST), atau pesan cocok pola
  return code === '42703' || code === 'PGRST204' || MISSING_PRIVATE_COLUMN_RE.test(msg)
}

/**
 * Memastikan `sourceType` yang dikirim klien hanya salah satu dari tiga nilai
 * sah. Nilai apa pun di luar itu (termasuk bukan string) diganti
 * 'off_portal_link'. Mencegah klien menulis nilai sembarang ke kolom
 * `source_type` dan `platform_source`.
 */
function normalizeSourceType(raw: unknown): OffPortalSourceType {
  if (raw === 'off_portal_poster' || raw === 'off_portal_caption' || raw === 'off_portal_link') return raw  // hanya tiga nilai yang diizinkan
  // Nilai tidak dikenal: anggap tautan
  return 'off_portal_link'
}

/**
 * Menebak jenis pekerjaan dari judul + deskripsi memakai kata kunci.
 *
 * @returns 'internship' | 'part-time' | 'freelance' | 'contract' | 'full-time' (bawaan).
 *
 * Urutan pengecekan penting: kata magang diperiksa lebih dulu, sehingga teks
 * "magang part-time" menjadi 'internship'. Regex memakai `\b` (batas kata)
 * agar "intern" tidak cocok di tengah kata lain; karena `\b` pula, "internship"
 * harus ditulis terpisah di daftar. `part[\s-]*time` cocok untuk
 * "part time", "part-time", "parttime". Kalau diubah: menambah kata kunci di
 * sini langsung mengubah nilai kolom `type` pada lowongan yang disimpan.
 */
function inferJobType(title: string, description: string): string {
  // Gabungkan judul dan deskripsi, huruf kecil
  const hay = `${title} ${description}`.toLowerCase()
  if (/\b(magang|intern|internship|kerja praktik|pkl|msib)\b/.test(hay)) return 'internship'  // kata magang dan sejenisnya: magang
  if (/\b(part[\s-]*time|paruh waktu)\b/.test(hay)) return 'part-time'  // paruh waktu
  if (/\b(freelance|lepas)\b/.test(hay)) return 'freelance'  // lepas atau freelance
  if (/\b(kontrak|contract)\b/.test(hay)) return 'contract'  // kontrak
  // Selain itu: penuh waktu
  return 'full-time'
}

/**
 * Menebak mode kerja dari lokasi + deskripsi.
 *
 * @returns 'hybrid' | 'remote' | 'on-site', atau null bila tidak ada petunjuk.
 *
 * Urutan: hybrid dicek paling dulu, lalu remote (termasuk 'wfh'), lalu on-site
 * ('wfo', 'di kantor'). Jadi teks yang menyebut hybrid dan remote sekaligus
 * dianggap hybrid. null disimpan sebagai NULL di kolom `workplace_type`.
 */
function inferWorkplaceType(location: string, description: string): 'remote' | 'hybrid' | 'on-site' | null {
  // Gabungkan lokasi dan deskripsi, huruf kecil
  const hay = `${location} ${description}`.toLowerCase()
  if (/\bhybrid\b/.test(hay)) return 'hybrid'  // hybrid
  if (/\b(remote|wfh|work from home)\b/.test(hay)) return 'remote'  // remote atau kerja dari rumah
  if (/\b(on[\s-]*site|wfo|di kantor)\b/.test(hay)) return 'on-site'  // di kantor atau on-site
  // Tidak ketahuan
  return null
}

/**
 * Type guard TypeScript: `raw is string` berarti bila fungsi mengembalikan
 * true, TypeScript menganggap `raw` bertipe string di cabang itu. Regex
 * memeriksa pola UUID 8-4-4-4-12 karakter heksadesimal (tidak peka huruf besar).
 */
function isUuid(raw: unknown): raw is string {
  // Harus teks berformat UUID
  return typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.trim())
}

/**
 * Memeriksa lewat satu query uji apakah seluruh kolom migrasi privat sudah ada.
 * Padanan SQL: `SELECT id, created_by, ... FROM jobs LIMIT 1`.
 *
 * @param db Objek yang cukup punya method `from` (Pick<SupabaseClient, 'from'>),
 *           sehingga tes bisa memakai tiruan sederhana.
 * @returns `{ ready: true }` bila query sukses; `{ ready: false, error }` bila
 *          galatnya tergolong "kolom tidak ada".
 *
 * Kasus tepi: galat jenis lain (jaringan, izin) dilempar sebagai Error
 * (`private jobs schema check failed: ...`) dan akan menjadi HTTP 500 di route.
 * Efek samping: satu query baca ke database setiap kali dipanggil.
 */
/** Periksa apakah seluruh kolom migrasi privat sudah tersedia di tabel `jobs`. */
export async function checkPrivateJobsSchemaReady(db: Pick<SupabaseClient, 'from'>): Promise<{ ready: boolean; error?: any }> {
  // Padanan SQL: SELECT id, created_by, visibility, source_type, source_group_id, publication_fingerprint FROM jobs LIMIT 1
  const { error } = await db.from('jobs').select(PRIVATE_COLUMNS).limit(1)
  if (!error) return { ready: true }  // tanpa galat: kolom sudah ada
  if (isMissingPrivateColumnError(error)) return { ready: false, error }  // kolom belum ada: migrasi belum dijalankan
  // Galat lain dilempar ke pemanggil
  throw new Error(`private jobs schema check failed: ${error.message ?? String(error)}`)
}

/**
 * Fungsi utama: menyimpan 1..N kandidat lowongan sebagai lowongan privat milik
 * `userId`. Idempoten: memanggilnya berulang dengan data yang sama tidak
 * membuat baris dobel.
 *
 * @param db       Klien Supabase (atau tiruan di tes).
 * @param userId   ID pengguna dari token login; menjadi nilai `created_by`.
 * @param rawItems Nilai mentah `body.jobs` dari klien (bertipe unknown).
 * @param now      Waktu sekarang (bisa disuntik untuk tes); dipakai untuk `posted_at`.
 * @returns Promise<SaveOffPortalResult>.
 *
 * Langkah:
 * 1. Bila rawItems bukan array berisi minimal satu elemen: kembalikan
 *    code 'invalid_items'.
 * 2. Cek skema (checkPrivateJobsSchemaReady). Bila migrasi belum ada:
 *    kembalikan migrationRequired (tidak menulis apa pun).
 * 3. Potong daftar menjadi paling banyak MAX_OFF_PORTAL_CANDIDATES elemen.
 * 4. Hitung lowongan privat milik pengguna; bila jumlah + kandidat baru
 *    melebihi 200: code 'private_jobs_limit_reached'.
 * 5. Untuk tiap kandidat: lewati bila bukan objek atau tanpa judul; bersihkan
 *    dan potong tiap field; cek duplikat berdasarkan fingerprint; bila belum
 *    ada, INSERT; tangani balapan (23505) dengan memakai baris yang sudah ada.
 * 6. Bila tidak ada baris sama sekali yang dihasilkan: 'invalid_items'.
 *    Bila ada: kembalikan ringkasan (baru, duplikat) dan daftar baris.
 *
 * Efek samping: membaca dan MENULIS tabel `jobs` (INSERT). Tidak ada panggilan
 * jaringan lain. Kalau diubah: menghapus pemeriksaan fingerprint membuat setiap
 * klik Simpan menambah baris dobel; mengganti `visibility: 'private'` menjadi
 * nilai lain bisa membuat lowongan terlihat pengguna lain.
 */
export async function savePrivateOffPortalJobs(
  db: Pick<SupabaseClient, 'from'>,  // klien database
  userId: string,  // ID pengguna pemilik lowongan
  rawItems: unknown,  // daftar kandidat dari pengguna (belum tentu valid)
  now: Date = new Date(),  // waktu saat ini, bisa diganti saat tes
): Promise<SaveOffPortalResult> {  // hasil penyimpanan
  // `Array.isArray` menjaga dua hal sekaligus: nilai harus berupa array dan
  // tidak boleh kosong. Pengguna belum memilih kandidat apa pun bila kosong.
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    // Daftar kosong: tidak ada yang disimpan
    return {
      saved: false,  // tidak tersimpan
      migrationRequired: false,  // bukan karena migrasi
      code: 'invalid_items',  // kode galat
      message: 'Pilih minimal satu kandidat lowongan untuk disimpan.',  // pesan untuk pengguna
      insertedCount: 0,  // tidak ada yang baru
      duplicateCount: 0,  // tidak ada yang duplikat
      jobs: [],  // daftar kosong
    }
  }

  // Langkah 2: pastikan kolom migrasi ada SEBELUM menyentuh data apa pun.
  const schema = await checkPrivateJobsSchemaReady(db)
  if (!schema.ready) {  // kolom lowongan pribadi belum ada
    // Migrasi belum dijalankan: kembalikan pesan khusus
    return {
      saved: false,  // tidak tersimpan
      migrationRequired: true,  // butuh migrasi
      code: 'private_jobs_migration_required',  // kode galat
      message: PRIVATE_JOBS_MIGRATION_MESSAGE,  // pesan migrasi
      insertedCount: 0,  // tidak ada yang baru
      duplicateCount: 0,  // tidak ada yang duplikat
      jobs: [],  // daftar kosong
    }
  }

  // Sama dengan batas pratinjau (MAX_OFF_PORTAL_CANDIDATES): kandidat yang ditampilkan parse harus bisa disimpan semuanya.
  // `as SaveOffPortalJobItemInput[]` adalah type assertion: kita menyatakan
  // kepada TypeScript bahwa isinya berbentuk itu (tanpa pemeriksaan saat
  // runtime; pemeriksaan sebenarnya dilakukan per field di dalam loop).
  // `.slice(0, N)` mengambil N elemen pertama; kelebihannya diabaikan diam-diam.
  const items = (rawItems as SaveOffPortalJobItemInput[]).slice(0, MAX_OFF_PORTAL_CANDIDATES)

  // Batas per pengguna. Gagal menghitung tidak menghalangi simpan (batas ini perlindungan, bukan syarat benar-salah).
  // Padanan SQL: SELECT COUNT(*) FROM jobs WHERE created_by = $userId AND visibility = 'private'.
  // Opsi `{ count: 'exact', head: true }` meminta jumlah baris saja tanpa
  // membawa isi baris. `countRes` bertipe any karena bentuk balasan count
  // tidak diketik di sini.
  const countRes: any = await db
    .from('jobs')  // dari tabel jobs
    .select('id', { count: 'exact', head: true })  // hitung baris tanpa mengambil datanya (COUNT)
    .eq('created_by', userId)  // milik pengguna ini
    .eq('visibility', 'private')  // yang bersifat pribadi; padanan SQL: SELECT COUNT(*) FROM jobs WHERE created_by = :userId AND visibility = 'private'
  // Kondisi lengkap: tidak ada galat DAN `count` memang angka DAN jumlah yang
  // sudah ada + jumlah kandidat dalam kiriman ini melebihi batas. Kalau
  // penghitungan gagal (galat), pemeriksaan batas dilewati. Catatan:
  // `items.length` menghitung semua kandidat kiriman, termasuk yang nanti
  // dilewati karena tidak valid atau duplikat, jadi batas ini sedikit konservatif.
  if (!countRes?.error && typeof countRes?.count === 'number' && countRes.count + items.length > MAX_PRIVATE_OFF_PORTAL_JOBS_PER_USER) {
    // Sudah mencapai batas lowongan pribadi per pengguna: tolak
    return {
      saved: false,  // tidak tersimpan
      migrationRequired: false,  // bukan karena migrasi
      code: 'private_jobs_limit_reached',  // kode galat
      message: PRIVATE_JOBS_LIMIT_MESSAGE,  // pesan batas
      insertedCount: 0,  // tidak ada yang baru
      duplicateCount: 0,  // tidak ada yang duplikat
      jobs: [],  // daftar kosong
    }
  }
  // Dipakai bila klien tidak mengirim sourceGroupId yang valid: satu UUID baru
  // yang sama untuk semua kandidat dalam permintaan ini, sehingga mereka
  // dikelompokkan sebagai satu sumber.
  const fallbackGroupId = crypto.randomUUID()
  // Baris hasil yang akan dikembalikan
  const savedRows: SavedOffPortalJobRow[] = []
  // Jumlah lowongan baru
  let insertedCount = 0
  // Jumlah duplikat
  let duplicateCount = 0

  // Loop sekuensial (`for...of` dengan `await` di dalamnya): satu kandidat
  // diproses sampai selesai baru kandidat berikutnya. Sengaja berurutan, bukan
  // Promise.all, agar batas dan deteksi duplikat dalam satu kiriman konsisten
  // (dugaan; alasan pastinya tidak tercatat di kode).
  for (const raw of items) {
    // Elemen yang bukan objek (null, angka, string) dilewati tanpa galat.
    if (!raw || typeof raw !== 'object') continue
    // Judul wajib. `.trim()` buang spasi tepi, `.slice(0, 300)` batasi panjang
    // (padanan batas kolom/keamanan). Judul kosong berarti kandidat dilewati.
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : ''
    if (!title) continue  // tanpa judul: lewati
    // Bila perusahaan kosong, dipakai nilai bawaan 'Perusahaan (Off-Portal)'.
    // Ekspresi `a && b ? x : y`: cek tipe string DAN tidak kosong setelah trim.
    const company =
      (typeof raw.company === 'string' && raw.company.trim() ? raw.company.trim() : 'Perusahaan (Off-Portal)').slice(0, 200)  // perusahaan, cadangan teks bawaan, dipotong 200 huruf
    // Lokasi kosong diganti 'Indonesia'; dipotong 120 karakter.
    const location = (typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim() : 'Indonesia').slice(0, 120)
    // Tautan lamaran harus URL publik yang valid dan BUKAN postingan media
    // sosial. Bila gagal, applyUrl = null.
    // Tautan postingan Instagram/X/Facebook/dst. bukan tautan lamaran, walau klien lama masih mengirimnya.
    const applyUrl =
      typeof raw.applyUrl === 'string' && isPublicHttpUrl(raw.applyUrl) && !isSocialPostUrl(raw.applyUrl) ? raw.applyUrl.trim() : null  // tautan melamar hanya bila URL publik dan bukan tautan postingan media sosial
    // WhatsApp (mis. wa.me): cukup URL publik valid. Dipakai hanya sebagai
    // cadangan tautan bila applyUrl kosong (lihat externalUrl di bawah).
    const whatsappUrl = typeof raw.whatsappUrl === 'string' && isPublicHttpUrl(raw.whatsappUrl) ? raw.whatsappUrl.trim() : null
    // Email rekruter: diterima hanya bila lolos validasi format; selain itu null.
    const applyEmail = typeof raw.applyEmail === 'string' && isValidApplyEmail(raw.applyEmail.trim()) ? raw.applyEmail.trim() : null
    // Deskripsi dipotong sesuai batas teks parser (MAX_OFF_PORTAL_TEXT_CHARS).
    const rawDesc = typeof raw.description === 'string' ? raw.description.trim().slice(0, MAX_OFF_PORTAL_TEXT_CHARS) : ''
    // Pastikan alamat email HR yang terdeteksi tercantum di description agar classifyJobChannel & EmailApplyPanel membacanya konsisten.
    // Bila deskripsi kosong, dibuat deskripsi pendek dari "judul — perusahaan".
    const descBase = rawDesc || `${title} — ${company}`
    // Bila ada email rekruter tetapi belum tertulis di deskripsi (dicek tidak
    // peka huruf besar), tambahkan baris "Email rekruter: ..." di akhir.
    const description =
      applyEmail && !descBase.toLowerCase().includes(applyEmail.toLowerCase())  // bila ada email rekruter dan belum ada di teks
        ? `${descBase}\n\nEmail rekruter: ${applyEmail}`  // tambahkan email di akhir deskripsi
        : descBase  // kalau tidak, pakai deskripsi apa adanya
    // Nilai sourceType dijaga hanya salah satu dari tiga yang sah.
    const sourceType = normalizeSourceType(raw.sourceType)
    // Pakai sourceGroupId dari klien bila bentuknya UUID; kalau tidak, pakai
    // fallbackGroupId. Type guard isUuid membuat TypeScript tahu `raw.sourceGroupId`
    // adalah string di cabang true.
    const sourceGroupId = isUuid(raw.sourceGroupId) ? raw.sourceGroupId.trim() : fallbackGroupId
    // Fingerprint: bila klien mengirim hash SHA-256 yang sah (tepat 64 karakter
    // heksadesimal, regex `^[a-f0-9]{64}$`), dipakai apa adanya (huruf kecil).
    // Bila tidak, dihitung ulang oleh server dari isi lowongan.
    const publicationFingerprint =
      typeof raw.publicationFingerprint === 'string' && /^[a-f0-9]{64}$/i.test(raw.publicationFingerprint.trim())  // sidik jari dari kandidat bila berupa heksadesimal 64 karakter
        ? raw.publicationFingerprint.trim().toLowerCase()  // pakai sidik jari itu
        : buildPublicationFingerprint({ title, company, applyUrl, applyEmail, description })  // kalau tidak, hitung sendiri dari isi lowongan
    // Kolom `external_url`: tautan lamaran dulu, kalau tidak ada tautan
    // WhatsApp, kalau tidak ada juga null. (`?? null` di ujung sebenarnya tidak
    // mengubah hasil karena kedua nilai sudah string-atau-null.)
    const externalUrl = applyUrl ?? whatsappUrl ?? null

    // Idempotensi. Padanan SQL:
    // SELECT * FROM jobs WHERE created_by = $userId AND publication_fingerprint = $fp LIMIT 1
    // Idempotensi: cek apakah lowongan privat dengan fingerprint ini sudah disimpan pengguna yang sama.
    const existingRes = await db
      .from('jobs')  // dari tabel jobs
      .select('*')  // semua kolom
      .eq('created_by', userId)  // milik pengguna ini
      .eq('publication_fingerprint', publicationFingerprint)  // dengan sidik jari yang sama; padanan SQL: SELECT * FROM jobs WHERE created_by = :userId AND publication_fingerprint = :fp
      .limit(1)  // satu baris sudah cukup
    // Galat query. Bila galatnya "kolom tidak ada" (skema berubah di tengah
    // jalan), kembalikan migrationRequired; galat lain dilempar menjadi Error
    // dan route mengubahnya menjadi HTTP 500.
    if (existingRes.error) {
      if (isMissingPrivateColumnError(existingRes.error)) {  // galat karena kolom belum ada
        // Migrasi belum dijalankan
        return {
          saved: false,  // tidak tersimpan
          migrationRequired: true,  // butuh migrasi
          code: 'private_jobs_migration_required',  // kode galat
          message: PRIVATE_JOBS_MIGRATION_MESSAGE,  // pesan migrasi
          insertedCount: 0,  // tidak ada yang baru
          duplicateCount: 0,  // tidak ada yang duplikat
          jobs: [],  // daftar kosong
        }
      }
      // Galat lain dilempar
      throw new Error(`private job lookup failed: ${existingRes.error.message}`)
    }
    // `Array.isArray(...) ? data[0] : null` = ambil baris pertama bila ada.
    const existing = Array.isArray(existingRes.data) ? existingRes.data[0] : null
    // Sudah pernah disimpan: tambah penghitung duplikat, kembalikan baris lama
    // dengan penanda alreadySaved, lalu `continue` ke kandidat berikutnya
    // tanpa INSERT. `{ ...obj, alreadySaved: true }` = salin objek lalu timpa
    // satu field (spread syntax).
    if (existing) {
      // Lowongan sudah pernah disimpan: hitung sebagai duplikat
      duplicateCount++
      // Kembalikan baris lama dengan penanda alreadySaved
      savedRows.push({ ...(existing as SavedOffPortalJobRow), alreadySaved: true })
      // Lanjut ke kandidat berikutnya
      continue
    }

    // Bentuk baris yang akan di-INSERT. Catatan nilai:
    // - platform_source diisi sourceType (mis. 'off_portal_poster'), sehingga
    //   lowongan ini dikenali sebagai bukan hasil scrape portal;
    // - status 'active'; posted_at = waktu `now` (format ISO 8601);
    // - created_by + visibility 'private' = kepemilikan pribadi;
    // - `'private' as const` mengunci tipe menjadi literal 'private', bukan string.
    const rowPayload = {
      title,  // judul
      company,  // perusahaan
      location,  // lokasi
      type: inferJobType(title, description),  // jenis pekerjaan hasil tebakan dari kata di judul dan deskripsi
      workplace_type: inferWorkplaceType(location, description),  // tipe tempat kerja hasil tebakan
      description,  // deskripsi
      platform_source: sourceType,  // sumber platform sama dengan tipe sumber
      external_url: externalUrl,  // tautan melamar
      status: 'active',  // lowongan langsung aktif
      posted_at: now.toISOString(),  // waktu terbit
      created_by: userId,  // pemilik lowongan
      visibility: 'private' as const,  // pribadi: hanya pemilik yang bisa melihat
      source_type: sourceType,  // tipe sumber
      source_group_id: sourceGroupId,  // ID kelompok sumber
      publication_fingerprint: publicationFingerprint,  // sidik jari untuk deteksi duplikat
    }

    // Padanan SQL: INSERT INTO jobs (...) VALUES (...) RETURNING *.
    // `.select('*')` sesudah insert berarti "kembalikan baris yang baru dibuat".
    const insertRes = await db.from('jobs').insert(rowPayload).select('*')
    // Galat INSERT: tiga kemungkinan. (1) kolom tidak ada -> migrationRequired;
    // (2) kode 23505 (unique_violation Postgres) -> balapan, baca baris yang
    // sudah ada lalu pakai; (3) lainnya -> lempar Error.
    if (insertRes.error) {
      if (isMissingPrivateColumnError(insertRes.error)) {  // galat saat menyimpan
        return {  // galat karena kolom belum ada
          saved: false,  // tidak tersimpan
          migrationRequired: true,  // butuh migrasi
          code: 'private_jobs_migration_required',  // kode galat
          message: PRIVATE_JOBS_MIGRATION_MESSAGE,  // pesan migrasi
          insertedCount: 0,  // tidak ada yang baru
          duplicateCount: 0,  // tidak ada yang duplikat
          jobs: [],  // daftar kosong
        }
      }
      // Dua permintaan simpan bersamaan untuk lowongan yang sama: indeks unik menang, baris yang sudah ada dipakai ulang.
      // Penjelasan: SELECT lalu INSERT tidak atomik, jadi permintaan kedua bisa
      // lolos SELECT sebelum permintaan pertama selesai INSERT. Kode 23505 =
      // pelanggaran indeks unik. Indeksnya (idx_jobs_private_fingerprint_unique
      // pada kolom created_by + publication_fingerprint, hanya untuk baris
      // visibility 'private') didefinisikan di berkas migrasi SQL privat.
      // Bila baris pemenang berhasil dibaca, dipakai ulang sebagai duplikat.
      if (String(insertRes.error.code ?? '') === '23505') {
        const raced = await db  // ambil baris yang disimpan proses lain (balapan)
          .from('jobs')  // dari tabel jobs
          .select('*')  // semua kolom
          .eq('created_by', userId)  // milik pengguna ini
          .eq('publication_fingerprint', publicationFingerprint)  // dengan sidik jari yang sama
          .limit(1)  // satu baris
        // Baris yang ditemukan
        const row = Array.isArray(raced.data) ? raced.data[0] : null
        if (!raced.error && row) {  // ada baris: dihitung duplikat
          // Hitung duplikat
          duplicateCount++
          // Kembalikan baris yang sudah ada
          savedRows.push({ ...(row as SavedOffPortalJobRow), alreadySaved: true })
          // Lanjut ke kandidat berikutnya
          continue
        }
      }
      // Galat lain dilempar
      throw new Error(`private job insert failed: ${insertRes.error.message}`)
    }
    // `insertRes.data` berupa array (karena .select) atau satu objek; keduanya
    // ditangani. Bila ada baris, hitung sebagai insert baru (alreadySaved: false).
    const inserted = Array.isArray(insertRes.data) ? insertRes.data[0] : insertRes.data
    if (inserted) {  // baris berhasil disimpan
      // Hitung baru
      insertedCount++
      // Catat baris baru
      savedRows.push({ ...(inserted as SavedOffPortalJobRow), alreadySaved: false })
    }
  }

  // Tidak ada satu pun baris yang dihasilkan (semua kandidat tanpa judul atau
  // bukan objek): kembalikan 'invalid_items'.
  if (savedRows.length === 0) {
    // Tidak ada baris sama sekali: kandidat tidak valid
    return {
      saved: false,  // tidak tersimpan
      migrationRequired: false,  // bukan karena migrasi
      code: 'invalid_items',  // kode galat
      message: 'Tidak ada kandidat lowongan valid yang bisa disimpan.',  // pesan untuk pengguna
      insertedCount: 0,  // tidak ada yang baru
      duplicateCount: 0,  // tidak ada yang duplikat
      jobs: [],  // daftar kosong
    }
  }

  // Susun pesan ringkasan memakai ternary bertingkat: baru + duplikat, hanya
  // baru, atau semuanya duplikat.
  const msg =
    insertedCount > 0 && duplicateCount > 0  // ada yang baru dan ada yang duplikat
      ? `${insertedCount} lowongan pribadi disimpan (${duplicateCount} sudah ada sebelumnya).`  // pesan gabungan
      : insertedCount > 0  // hanya ada yang baru
        ? `${insertedCount} lowongan pribadi berhasil disimpan.`  // pesan ada yang baru
        : `${duplicateCount} lowongan pribadi ini sudah pernah kamu simpan sebelumnya.`  // semua duplikat

  // Kembalikan hasil
  return {
    saved: true,  // tersimpan
    migrationRequired: false,  // tidak perlu migrasi
    message: msg,  // pesan untuk pengguna
    insertedCount,  // jumlah baru
    duplicateCount,  // jumlah duplikat
    jobs: savedRows,  // daftar lowongan
  }
}
