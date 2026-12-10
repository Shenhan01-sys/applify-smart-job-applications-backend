/**
 * ============================================================================
 * services/resume-file.service.ts  -  Aturan penyimpanan CV pengguna dan pembuatan "signed URL"-nya
 * ============================================================================
 *
 * PERAN FILE
 *   CV pengguna (PDF/DOC/DOCX) disimpan di Supabase Storage (bucket privat `resumes`). Bucket privat berarti
 *   berkas tidak bisa dibuka lewat alamat biasa; harus lewat "signed URL", yaitu alamat sementara yang
 *   ditandatangani server dan hangus setelah waktu tertentu. File ini berisi:
 *     - validasi path CV (hanya path milik pengguna itu sendiri yang diterima);
 *     - pembuatan signed URL untuk CV profil;
 *     - penyelarasan URL CV di baris persetujuan (`approval_requests.resume_url`) bila pengguna mengganti atau
 *       menghapus CV sesudah draf diajukan.
 *   Keamanan: URL dari klien TIDAK dipakai. Server selalu membaca path dari tabel `profiles` pengguna yang login,
 *   sehingga worker/ekstensi tidak pernah diarahkan mengunduh berkas milik orang lain.
 *
 * POSISI DI ALUR APPLIFY (pemakai langsung -> rute)
 *   - api/routes/approval.ts
 *       * `resumeUrlForUser`            <- POST /api/approvals (draf diajukan ke halaman /approvals)
 *       * `currentResumeUrlForApproval` <- POST /api/approvals/:id/approve (pengguna menyetujui)
 *   - services/queue-guard.ts (`syncApprovedRowResume` memanggil `currentResumeUrlForApproval`), dipanggil lewat
 *     `requireApprovedRow` dari QueueService (services/queue.service.ts) saat tugas lamaran dimasukkan ke antrean:
 *       POST /api/approvals/:id/approve, POST /api/approvals/:id/rerun (services/rerun-guard.ts), dan
 *       POST /api/approvals/:id/extension-consent (services/extension-consent.ts).
 *   - services/extension-documents.ts (`ownResumePath`, `RESUME_BUCKET`) <- GET /api/extension/documents/:approvalId/:kind
 *     (ekstensi Chrome mengunduh CV untuk diunggah ke formulir).
 *   - services/extension-planner.ts (`resumeUrlForUser`) <- POST /api/extension/plan-form.
 *   File ini sendiri tidak memanggil file lain di backend; ia hanya memakai klien Supabase yang diberikan pemanggil.
 *
 * ANALOGI LARAVEL/MySQL
 *   Mirip `Storage::disk('private')->temporaryUrl($path, now()->addDays(7))` di Laravel (URL sementara untuk berkas
 *   privat), ditambah `Rule` validasi path agar pengguna tidak bisa meminta berkas orang lain (seperti policy
 *   "hanya pemilik"). Pencarian `profiles` setara `SELECT resume_url FROM profiles WHERE id = ? LIMIT 1`.
 *
 * DAFTAR ISI
 *   - RESUME_BUCKET, RESUME_URL_TTL_SECONDS : nama bucket dan masa berlaku URL (7 hari).
 *   - FILE_NAME, RESUME_EXT (privat)        : pola nama berkas dan ekstensi yang sah.
 *   - ownResumePath()                       : validasi path "<user_id>/<nama-berkas>".
 *   - StorageDb (tipe)                      : bentuk minimal klien Supabase yang dibutuhkan.
 *   - signResumePath() (privat)             : buat signed URL dari path.
 *   - resumeUrlForUser()                    : signed URL untuk CV profil seorang pengguna.
 *   - resumePathFromSignedUrl()             : membongkar signed URL kembali menjadi path.
 *   - ApprovalResumeSync (tipe)             : hasil penyelarasan { url, changed }.
 *   - currentResumeUrlForApproval()         : menyelaraskan URL CV di baris persetujuan dengan CV profil sekarang.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa URL CV dari klien diabaikan dan dibuat ulang di server?
 *   J: Klien bisa memalsukan URL (mis. mengarah ke CV orang lain atau situs lain). Server hanya menerima path yang
 *      diawali user_id pengguna itu sendiri (ownResumePath), lalu menandatanganinya sendiri.
 *   T: Kenapa signed URL berlaku 7 hari, padahal persetujuan kedaluwarsa dalam 24 jam?
 *   J: Menurut komentar lama, job apply bisa diulang (rerun) sesudah persetujuan kedaluwarsa, jadi URL harus
 *      masih hidup. URL hanya tersimpan di baris approval milik pengguna itu (dilindungi RLS Supabase).
 *   T: Apa yang terjadi bila pengguna mengganti CV sesudah mengajukan draf?
 *   J: Objek lama dihapus sehingga URL lama mati. Saat disetujui/diantrekan, currentResumeUrlForApproval menandatangani
 *      ulang dari CV profil terbaru; bila profil tak punya CV sah, URL di persetujuan dikosongkan (null).
 */

/**
 * CV yang diunggah pengguna di Profil Saya disimpan di bucket Supabase Storage privat `resumes`.
 * `profiles.resume_url` berisi path objeknya, `<user_id>/<nama-berkas>`, bukan URL.
 *
 * Saat pengguna mengajukan draf ke Persetujuan, server membuat URL bertanda tangan (signed URL) dari path itu
 * dan menulisnya ke `approval_requests.resume_url`. Worker mengunduh URL itu lalu mengunggahnya ke formulir ATS.
 * URL dari klien tidak dipakai, supaya worker hanya mengunduh berkas milik pengguna itu sendiri.
 */
// Nama bucket di Supabase Storage (seperti nama "disk" di Laravel). Diekspor karena extension-documents.ts
// mengunduh berkas dari bucket yang sama. Kalau diubah, semua CV yang sudah diunggah tidak ditemukan lagi,
// kecuali bucket dan objeknya dipindahkan juga di Supabase.
export const RESUME_BUCKET = 'resumes'

// Hitungan: 7 hari x 24 jam x 60 menit x 60 detik = 604.800 detik. Supabase createSignedUrl meminta masa
// berlaku dalam DETIK. Kalau diperpendek (mis. 1 jam), tugas lamaran yang diulang beberapa hari kemudian
// akan mendapat URL mati dan worker gagal mengunduh CV.
/**
 * Masa berlaku URL. Persetujuan kedaluwarsa dalam 24 jam, tetapi job apply bisa diulang sesudahnya,
 * jadi URL dibuat berlaku 7 hari. URL hanya tersimpan di baris approval milik pengguna itu (RLS).
 */
export const RESUME_URL_TTL_SECONDS = 7 * 24 * 60 * 60

// 47.1 Sup-5: izinkan spasi dan tanda kurung wajar pada nama berkas CV lama ("CV Budi (final).pdf"),
// sambil tetap menolak karakter kontrol, path separator, dan "..".
// Membaca pola FILE_NAME bagian demi bagian:
//   ^                      awal teks
//   [A-Za-z0-9]            karakter PERTAMA harus huruf atau angka (menolak nama diawali titik/spasi/tanda hubung)
//   [A-Za-z0-9 ._()\-]     karakter berikutnya boleh: huruf, angka, spasi, titik, garis bawah, kurung buka/tutup,
//                          tanda hubung (di dalam [...] tanda hubung harus ditulis \- agar tidak dianggap rentang)
//   {0,119}                0 sampai 119 karakter lanjutan, jadi total nama 1 sampai 120 karakter
//   $                      akhir teks
// Perhatikan "/" TIDAK ada di himpunan, sehingga nama tidak bisa membawa subfolder.
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()\-]{0,119}$/
// Ekstensi sah: \. = titik harfiah, (pdf|doc|docx) = salah satu, $ = harus di akhir nama, flag i = huruf besar/kecil sama.
const RESUME_EXT = /\.(pdf|doc|docx)$/i

/*
 * Penjelasan tambahan untuk ownResumePath (JSDoc asli tepat di bawah).
 * Parameter: value - nilai kolom `profiles.resume_url` (tak dipercaya, bertipe unknown); userId - id pengguna yang login.
 * Nilai kembali: path yang sudah di-trim bila sah, atau null.
 * Langkah: (1) value dan userId harus string, userId tidak kosong. (2) trim, lalu pisah dengan "/" ; harus TEPAT 2
 *   bagian dan bagian pertama harus sama dengan userId (jadi berkas hanya di folder milik pengguna itu).
 *   (3) bagian kedua (nama berkas) harus lolos pola FILE_NAME, tidak memuat "..", dan berekstensi pdf/doc/docx.
 * Efek samping: tidak ada. Ini penjaga keamanan utama file ini (mencegah path traversal dan akses CV orang lain).
 * Kalau diubah: bila cek `parts[0] !== userId` dihapus, pengguna A bisa menyimpan path folder pengguna B dan
 *   server akan menandatangani URL CV milik B. Bila `name.includes('..')` dihapus, nama seperti "a..pdf" akan
 *   lolos (FILE_NAME mengizinkan titik beruntun). Cek ini adalah lapis pengaman tambahan terhadap path traversal,
 *   karena "/" sudah tidak mungkin ada di nama.
 */
/** Path objek CV yang sah milik pengguna ini, atau null. Menolak folder lain, subfolder, `..`, dan ekstensi lain. */
export function ownResumePath(value: unknown, userId: string): string | null {
  // Bukan teks, atau userId kosong: bukan jalur yang sah.
  if (typeof value !== 'string' || typeof userId !== 'string' || !userId) return null
  // Buang spasi pinggir.
  const v = value.trim()
  // Pecah di tanda garis miring.
  const parts = v.split('/')
  // Harus tepat dua bagian dan bagian pertama = id pengguna (mencegah akses ke berkas milik orang lain).
  if (parts.length !== 2 || parts[0] !== userId) return null
  // Nama berkas.
  const name = parts[1]
  // Nama harus lolos pola aman, tanpa "..", dan berekstensi pdf, doc, atau docx.
  if (!FILE_NAME.test(name) || name.includes('..') || !RESUME_EXT.test(name)) return null
  // Lolos: kembalikan jalur yang sudah bersih.
  return v
}

// Tipe StorageDb = bentuk MINIMAL klien Supabase yang dibutuhkan file ini, supaya mudah ditiru di tes.
//   from(t)                  : mengakses tabel (dipakai untuk profiles); bertipe any agar tidak terikat tipe Supabase penuh.
//   storage.from(bucket)     : mengakses bucket Storage; hanya butuh createSignedUrl(path, expiresIn) yang mengembalikan
//                              Promise berisi { data: { signedUrl? } atau null, error: { message } atau null }.
// `type X = {...}` (alias tipe) hanya ada saat kompilasi, tidak menghasilkan kode JavaScript.
type StorageDb = {
  from(t: string): any  // nama tabel diberikan (untuk kueri profil)
  storage: { from(bucket: string): { createSignedUrl(path: string, expiresIn: number): Promise<{ data: { signedUrl?: string } | null; error: { message: string } | null }> } }  // penyimpanan: buat URL bertanda tangan untuk satu jalur dengan masa berlaku
}

/*
 * Penjelasan tambahan untuk signResumePath (fungsi privat).
 * Parameter: db - klien Supabase; path - path CV yang SUDAH lolos ownResumePath.
 * Nilai kembali: string URL https, atau null. Efek samping: satu panggilan jaringan ke Supabase Storage
 *   (membuat URL tidak mengubah berkas; tidak ada tulisan ke database).
 * Kasus tepi: `signed?.data?.signedUrl` memakai optional chaining supaya tidak melempar galat bila `data` null.
 *   Hasil yang bukan "https://" dianggap gagal (mencegah URL http polos atau nilai aneh dipakai worker).
 */
/** Menandatangani path CV yang sudah tervalidasi. Null bila penandatanganan gagal atau hasilnya bukan https. */
async function signResumePath(db: StorageDb, path: string): Promise<string | null> {
  // Minta URL bertanda tangan (masa berlaku 7 hari) untuk jalur itu.
  const signed = await db.storage.from(RESUME_BUCKET).createSignedUrl(path, RESUME_URL_TTL_SECONDS)
  // Ambil URL-nya.
  const url = signed?.data?.signedUrl
  // Galat, bukan teks, atau bukan https: gagal (null).
  if (signed?.error || typeof url !== 'string' || !url.startsWith('https://')) return null
  // Kembalikan URL.
  return url
}

/*
 * Penjelasan tambahan untuk resumeUrlForUser.
 * Parameter: db - klien Supabase (di rute: variabel `supabase`); userId - id pengguna (dari JWT, bukan dari klien).
 * Nilai kembali: signed URL (string) atau null.
 * Langkah: (1) baca kolom resume_url dari tabel profiles baris milik userId. Padanan SQL:
 *     SELECT resume_url FROM profiles WHERE id = :userId LIMIT 1
 *   `.maybeSingle()` = boleh nol atau satu baris (tidak melempar galat bila kosong).
 *   (2) validasi path dengan ownResumePath. (3) tandatangani dengan signResumePath.
 * Kasus tepi: galat query -> null (tanpa log). Pengecualian tak terduga -> console.warn lalu null.
 *   Hanya `message` galat yang dicatat, supaya tidak membocorkan detail lain ke log.
 * Efek samping: membaca DB dan memanggil Storage; tidak menulis apa pun.
 * Kalau diubah: mengembalikan `data.resume_url` mentah (tanpa ownResumePath) berarti isi kolom yang bisa dipalsukan
 *   langsung dipakai sebagai path penandatanganan.
 */
/** URL bertanda tangan untuk CV pengguna, atau null bila pengguna belum mengunggah CV atau penandatanganan gagal. */
export async function resumeUrlForUser(db: StorageDb, userId: string): Promise<string | null> {
  // try: galat apa pun menjadi null.
  try {
    // Ambil jalur CV dari profil pengguna. SQL padanan: SELECT resume_url FROM profiles WHERE id = :user LIMIT 1.
    const { data, error } = await db.from('profiles').select('resume_url').eq('id', userId).maybeSingle()
    // Galat database: null.
    if (error) return null
    // Pastikan jalur milik pengguna.
    const path = ownResumePath(data?.resume_url, userId)
    // Tidak sah: null.
    if (!path) return null
    // `return await` (bukan `return` saja) dipakai supaya galat dari signResumePath tertangkap oleh catch di bawah.
    return await signResumePath(db, path)
  } catch (e) {  // galat tak terduga
    // Catat peringatan (hanya pesan galat).
    console.warn('[resume-file] gagal membuat URL CV:', (e as Error)?.message)
    // Kembalikan null.
    return null
  }
}

/*
 * Penjelasan tambahan untuk resumePathFromSignedUrl.
 * Parameter: url - signed URL (unknown); userId - pemilik yang diharapkan.
 * Nilai kembali: path "<user_id>/<berkas>" atau null.
 * Langkah: (1) url harus string tak kosong. (2) `new URL(...).pathname` mengambil bagian path saja (tanpa
 *   "?token=..."), lalu decodeURIComponent mengembalikan "%20" menjadi spasi dll. (3) cocokkan dengan pola
 *   dan lolos-kan hasil tangkapannya ke ownResumePath.
 * Regex /\/storage\/v1\/object\/(?:sign|authenticated)\/resumes\/(.+)$/ dibaca:
 *   \/storage\/v1\/object\/   rangkaian harfiah "/storage/v1/object/" (garis miring di-escape dengan \)
 *   (?:sign|authenticated)    "sign" ATAU "authenticated"; (?: ) = grup tanpa menangkap
 *   \/resumes\/               bucket "resumes"
 *   (.+)$                     tangkap semua sisa path sampai akhir (= "<user_id>/<berkas>")
 * Kasus tepi: URL tidak valid membuat `new URL` melempar galat -> catch -> null.
 * Efek samping: tidak ada (murni).
 * Kalau diubah: pola ini bergantung pada format URL Supabase Storage; bila Supabase mengubah format, hasilnya
 *   null dan currentResumeUrlForApproval akan selalu menandatangani ulang (tidak berbahaya, hanya boros).
 */
/**
 * Path objek CV yang tertanam di URL bertanda tangan (`.../storage/v1/object/sign/resumes/<user_id>/<berkas>?token=`),
 * atau null bila bentuknya lain atau path-nya bukan milik pengguna itu.
 */
export function resumePathFromSignedUrl(url: unknown, userId: string): string | null {
  // Bukan teks atau kosong: null.
  if (typeof url !== 'string' || !url.trim()) return null
  // try: urai URL.
  try {
    // Ambil jalur URL dan decode persen-encoding.
    const pathname = decodeURIComponent(new URL(url.trim()).pathname)
    // Cocokkan pola URL bertanda tangan Supabase: /storage/v1/object/(sign atau authenticated)/resumes/<jalur>.
    const m = /\/storage\/v1\/object\/(?:sign|authenticated)\/resumes\/(.+)$/.exec(pathname)
    // m[1] = isi grup tangkapan pertama (bagian (.+)). Ternary: ada kecocokan -> validasi; tidak -> null.
    return m ? ownResumePath(m[1], userId) : null
  } catch {  // URL tidak valid
    // Kembalikan null.
    return null
  }
}

// Hasil penyelarasan CV persetujuan. `interface` = deklarasi bentuk objek (hanya tipe, tidak jadi kode JavaScript).
export interface ApprovalResumeSync {
  /** Nilai `approval_requests.resume_url` yang seharusnya dipakai sekarang. */
  url: string | null
  /** True bila berbeda dari nilai yang tersimpan di baris persetujuan, jadi baris itu perlu ditulis ulang. */
  changed: boolean
}

/*
 * Penjelasan tambahan untuk currentResumeUrlForApproval (JSDoc asli, termasuk daftar hasil, tepat di bawah).
 *
 * Parameter:
 *   db          - klien Supabase (harus punya `storage`; di tes dipakai tiruan).
 *   userId      - pemilik persetujuan.
 *   approvalUrl - nilai `approval_requests.resume_url` yang sekarang tersimpan (boleh null/undefined/kosong).
 * Nilai kembali: ApprovalResumeSync { url, changed }. Pemanggil menulis `url` ke baris persetujuan hanya bila `changed`.
 * Langkah kerja (setiap `return unchanged` = tidak mengubah apa pun):
 *   1. Normalisasi `current`: string tak kosong atau null. `unchanged` = { url: current, changed: false }.
 *   2. Baca profiles.resume_url milik userId (SQL: SELECT resume_url FROM profiles WHERE id = :userId LIMIT 1).
 *      Galat atau baris tidak ada -> unchanged (jangan menghapus CV karena galat sementara).
 *   3. Validasi path profil dengan ownResumePath. Tidak sah (profil tanpa CV): bila persetujuan masih punya URL ->
 *      { url: null, changed: true } (dikosongkan), bila tidak -> unchanged.
 *   4. Bila URL persetujuan sudah menunjuk path yang sama dengan CV profil -> unchanged (tidak perlu tanda tangan ulang).
 *   5. Selain itu tandatangani ulang dari CV profil. Berhasil -> { url: fresh, changed: fresh !== current };
 *      gagal -> unchanged.
 * Efek samping: membaca DB dan Storage saja. TIDAK menulis ke approval_requests (pemanggil yang menulis; lihat
 *   api/routes/approval.ts dan syncApprovedRowResume di services/queue-guard.ts).
 * Kalau diubah: bila langkah 3 mengembalikan unchanged saat profil tak punya CV, persetujuan akan tetap membawa
 *   URL ke objek yang sudah dihapus, sehingga worker/ekstensi gagal mengunduh CV. Bila galat DB diperlakukan
 *   sebagai "tidak ada CV", gangguan sesaat akan menghapus URL CV yang sebenarnya masih sah.
 */
/**
 * Menyelaraskan `approval_requests.resume_url` dengan CV profil saat ini (audit 26 November 2026, BS-U4-01).
 * URL di baris persetujuan dibekukan saat draf diajukan, sedangkan pengguna bisa mengganti atau menghapus CV di
 * Profil sesudahnya (objek lama langsung dihapus, jadi URL lama mati). Hasilnya:
 * - path CV profil sama dengan path di URL persetujuan: tidak berubah;
 * - profil punya CV lain: URL baru yang ditandatangani dari CV profil;
 * - profil tidak punya CV sah: null, karena objek lama sudah dihapus bersama CV profilnya;
 * - profil tidak terbaca, atau penandatanganan gagal: tidak berubah (jangan menghapus CV karena galat sementara).
 * Tidak menulis apa pun; pemanggil yang menyimpan hasilnya.
 */
export async function currentResumeUrlForApproval(
  db: StorageDb,  // klien dengan penyimpanan
  userId: string,  // pemilik
  approvalUrl: string | null | undefined  // URL CV yang tercatat di persetujuan
): Promise<ApprovalResumeSync> {
  // `current`: URL persetujuan yang dinormalisasi (string tak kosong, selain itu null).
  const current = typeof approvalUrl === 'string' && approvalUrl.trim() ? approvalUrl : null
  // Hasil "tidak ada perubahan", dipakai di banyak cabang di bawah supaya konsisten.
  const unchanged: ApprovalResumeSync = { url: current, changed: false }
  // try: galat apa pun mengembalikan keadaan tanpa perubahan.
  try {
    // Baca jalur CV profil terkini.
    const { data, error } = await db.from('profiles').select('resume_url').eq('id', userId).maybeSingle()
    // Galat query atau baris profil tidak ada: jangan mengambil keputusan (bisa hanya gangguan sementara).
    if (error || !data) return unchanged
    // Jalur profil dipastikan milik pengguna.
    const profilePath = ownResumePath(data.resume_url, userId)
    // Profil tidak punya CV sah: kosongkan URL persetujuan bila ada (objek lama sudah dihapus bersama CV profil).
    if (!profilePath) return current ? { url: null, changed: true } : unchanged
    // URL persetujuan sudah menunjuk CV yang sama dengan profil: biarkan, tidak perlu tanda tangan ulang.
    if (current && resumePathFromSignedUrl(current, userId) === profilePath) return unchanged
    // CV profil berbeda (atau persetujuan belum punya URL): buat signed URL baru dari CV profil.
    const fresh = await signResumePath(db, profilePath)
    // Di cabang ini path CV berbeda atau `current` null, jadi `fresh !== current` hampir pasti true; tetap dicek agar eksplisit.
    return fresh ? { url: fresh, changed: fresh !== current } : unchanged
  } catch (e) {  // galat tak terduga
    // Catat peringatan.
    console.warn('[resume-file] gagal menyelaraskan CV persetujuan:', (e as Error)?.message)
    // Kembalikan tanpa perubahan.
    return unchanged
  }
}
