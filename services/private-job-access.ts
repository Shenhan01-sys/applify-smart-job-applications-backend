/*
 * =====================================================================================================
 * services/private-job-access.ts  |  PENJAGA KEPEMILIKAN LOWONGAN PRIVAT
 * =====================================================================================================
 *
 * PERAN FILE
 *   Lowongan yang ditempel pengguna dari luar portal disimpan di tabel `jobs` sebagai baris privat
 *   (kolom `visibility = 'private'`, `created_by` = id pemilik). Backend memakai kunci service role Supabase yang
 *   MELEWATI Row Level Security, jadi aturan "hanya pemilik yang boleh melihat" harus ditegakkan oleh kode. File
 *   ini berisi tiga fungsi kecil untuk itu: cek kolom hilang, cek akses, dan query `jobs` yang aman.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil dari api/routes/approval.ts (POST /api/approvals saat membuat permintaan persetujuan, dan
 *   POST /api/approvals/:id/approve), services/queue-guard.ts (guardQueuePayload, dipakai POST /api/queue/apply
 *   dan POST /api/automation/queue), services/job-detail.service.ts (POST /api/jobs/:id/enrich),
 *   services/apply-channel.ts (klasifikasi kanal, GET /api/jobs/:id/channel), services/salary-benchmark.service.ts
 *   (GET /api/jobs/:id/salary-benchmark), dan services/applied-status.ts (POST /api/jobs/applied-status).
 *   File ini hanya membaca tabel `jobs`; tidak menulis.
 *
 * ANALOGI LARAVEL
 *   isJobAccessibleToUser mirip Policy (`$user->can('view', $job)`). selectJobWithVisibility mirip query
 *   Eloquent dengan global scope yang menambahkan kolom visibilitas, plus try/catch untuk skema lama.
 *
 * DAFTAR ISI
 *   MISSING_COL_RE                  pola pesan galat "kolom tidak ada"
 *   isMissingVisibilityColumnError() mengenali galat bahwa kolom visibility/created_by belum ada di DB
 *   isJobAccessibleToUser()          boleh tidaknya pengguna membaca satu baris jobs
 *   selectJobWithVisibility()        ambil satu baris jobs dengan kolom visibilitas, dengan fallback
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa lowongan privat orang lain dijawab "tidak ditemukan" (404), bukan "dilarang" (403)?
 *   J: Supaya keberadaan baris tidak bocor. Penyerang tidak bisa menebak id lowongan milik orang lain.
 *   T: Kenapa ada fallback ke query tanpa kolom visibility?
 *   J: Migrasi `DRAFT_2026-11-26_private_offportal_jobs.sql` bisa belum dijalankan di sebuah lingkungan. Tanpa
 *      fallback, semua rute akan galat; dengan fallback perilaku lama (semua baris dianggap publik) tetap jalan.
 *   T: Apa akibatnya bila `row.visibility !== 'private'` diganti `=== 'public'`?
 *   J: Baris lama yang visibility-nya null atau tidak ada (pra-migrasi) tidak lagi dianggap publik, sehingga
 *      lowongan lama akan tertolak untuk semua orang. Karena itu cek dibuat dari sisi "private".
 */
/**
 * Penjaga kepemilikan lowongan privat untuk rute & layanan backend yang membaca tabel `jobs` lewat service role.
 *
 * Prasyarat sebelum migrasi `DRAFT_2026-11-26_private_offportal_jobs.sql` boleh dijalankan:
 *   - Klien service role melewati RLS Supabase, jadi setiap rute/layanan wajib memastikan baris dengan
 *     `visibility = 'private'` hanya dapat dibaca/diubah oleh pemiliknya (`created_by === userId`).
 *   - Bila bukan pemiliknya -> dianggap tidak ditemukan (`404`, tidak membocorkan keberadaan baris).
 *   - Sebelum kolom `visibility` dan `created_by` ada di database, kode otomatis fallback tanpa galat
 *     (semua baris dianggap publik seperti perilaku lama).
 */

// Regex pesan galat yang menandakan kolom/skema belum ada. `|` = atau; flag `i` = tidak peka huruf besar-kecil.
// Dipasangkan dengan cek kedua di bawah (menyebut visibility atau created_by) agar galat kolom lain tidak ikut tertelan.
const MISSING_COL_RE = /visibility|created_by|column|schema cache|does not exist/i

/**
 * Mengenali galat Postgres/PostgREST yang berarti kolom `visibility` atau `created_by` belum ada di tabel `jobs`.
 *
 * Parameter: err = objek galat dari Supabase (atau galat yang dilempar). Nilai kembali: true bila ini galat kolom hilang.
 * Langkah: (1) err kosong -> false; (2) kode '42703' (Postgres: undefined_column) atau 'PGRST204' (PostgREST: kolom
 * tidak ada di schema cache) -> true; (3) bila tidak, cocokkan pesan dengan MISSING_COL_RE DAN pastikan pesan menyebut
 * visibility/created_by.
 * Kalau diubah: bila syarat kedua (menyebut visibility/created_by) dibuang, galat kolom lain ikut dianggap "kolom
 * visibility belum ada" dan query diulang tanpa kolom, menyembunyikan bug sebenarnya.
 */
export function isMissingVisibilityColumnError(err: any): boolean {
  if (!err) return false
  const code = String(err.code ?? '')
  const msg = String(err.message ?? '')
  if (code === '42703' || code === 'PGRST204') return true
  return MISSING_COL_RE.test(msg) && /visibility|created_by/i.test(msg)
}

/**
 * True bila baris `jobs` boleh diakses oleh `userId`:
 *   - Baris publik (`visibility` bukan `'private'`, termasuk `undefined`/`null` pra-migrasi): selalu boleh.
 *   - Baris privat (`visibility === 'private'`): hanya bila `userId` cocok persis dengan `created_by`.
 */
export function isJobAccessibleToUser(
  row: { visibility?: unknown; created_by?: unknown } | null | undefined,
  userId?: string | null
): boolean {
  // Parameter `row` bertipe objek ber-properti opsional dengan nilai `unknown` (tipe paling longgar yang tetap aman),
  // sehingga fungsi ini bisa dipanggil dengan baris jobs apa pun. Urutan cek: baris kosong -> false; bukan privat -> true;
  // privat -> true hanya bila userId string tak kosong dan persis sama dengan created_by.
  // Kalau diubah: mengganti `===` dengan perbandingan longgar atau menghapus cek `userId.length > 0` bisa membuka
  // lowongan privat bagi pengguna tanpa id.
  if (!row) return false
  if (row.visibility !== 'private') return true
  return typeof userId === 'string' && userId.length > 0 && row.created_by === userId
}

/**
 * Ambil satu baris `jobs` berdasarkan `id` sambil menyertakan `visibility, created_by` bila kolomnya sudah ada.
 * Bila database belum menjalankan migrasi privat (galat kolom hilang), ulangi secara otomatis hanya dengan `baseCols`.
 */
export async function selectJobWithVisibility(
  db: { from(table: string): any },
  jobId: string,
  baseCols: string
): Promise<{ data: Record<string, any> | null; error: any }> {
  // Padanan SQL query utama:  SELECT {baseCols}, visibility, created_by FROM jobs WHERE id = :jobId LIMIT 1
  // (`maybeSingle()` = paling banyak satu baris; tidak ditemukan bukan galat, hasilnya data: null.)
  // Dua jalur fallback ke `SELECT {baseCols} ...` tanpa kolom visibilitas: (a) Supabase mengembalikan objek { error }
  // berisi galat kolom hilang; (b) pemanggilan melempar exception dengan galat itu. Galat lain dilempar ulang (`throw err`).
  // Parameter `db` bertipe `{ from(table): any }` supaya tes bisa memberi tiruan klien tanpa Supabase asli.
  try {
    const first = await db
      .from('jobs')
      .select(`${baseCols}, visibility, created_by`)
      .eq('id', jobId)
      .maybeSingle()

    if (first?.error && isMissingVisibilityColumnError(first.error)) {
      return db.from('jobs').select(baseCols).eq('id', jobId).maybeSingle()
    }
    return first
  } catch (err) {
    if (isMissingVisibilityColumnError(err)) {
      return db.from('jobs').select(baseCols).eq('id', jobId).maybeSingle()
    }
    throw err
  }
}
