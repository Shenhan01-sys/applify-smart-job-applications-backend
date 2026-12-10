/**
 * services/extension-documents.ts: menyediakan berkas lamaran (CV, surat lamaran, transkrip, portofolio) untuk diunduh Ekstensi Browser.
 *
 * PERAN FILE
 * Ekstensi tidak punya izin host Supabase, jadi berkas lewat backend. Server membaca bucket privat `resumes` memakai service role (melewati RLS) dan mengirim byte berkas ke ekstensi.
 * Karena itu sebuah path dipercaya HANYA bila bentuknya persis yang ditulis frontend dan berada di folder pengguna itu sendiri; path lain tidak pernah diunduh (aturan sama dengan worker).
 * Surat lamaran tidak disimpan sebagai berkas: PDF dibuat saat itu juga dari teks `approval_requests.cover_letter` (tanpa dependensi luar). Teks galat storage/database tidak pernah ikut ke klien.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/extension.ts, rute GET /api/extension/documents/:approvalId/:kind (`isExtDocumentKind`, `loadExtensionDocument`, `EXT_DOCUMENT_MAX_BYTES`), sesudah rute memastikan persetujuan milik pengguna dan berstatus approved.
 * - Memanggil: services/cover-letter-pdf.ts (`buildCoverLetterPdf`), services/extension-file-targets.ts (`EXT_FILE_KINDS`, tipe `ExtFileKind`), services/extension-runner.ts (`ExtensionRunnerError`), services/resume-file.service.ts (`ownResumePath`, `RESUME_BUCKET`), tipe `GuardDb` dari services/queue-guard.ts.
 * - Padanan di worker: `worker/src/lib/profileDocuments.ts` dan `worker/src/lib/resumeFile.ts`.
 *
 * ANALOGI LARAVEL
 * Mirip Controller yang mengembalikan `Storage::disk('private')->download($path)` setelah memeriksa kepemilikan lewat Policy; di sini pengecekan kepemilikan dilakukan lewat bentuk path (`<user_id>/...`).
 *
 * DAFTAR ISI
 * - EXT_DOCUMENT_MAX_BYTES, DOWNLOAD_TIMEOUT_MS, CONTENT_TYPE: konstanta.
 * - isExtDocumentKind, ExtensionDocument, StorageDb: tipe dan type guard.
 * - attachmentFileName(name, suffix, ext), parseProfileDocumentPath(kind, value, userId): pembantu nama dan path.
 * - withTimeout, notFound, tooLarge, isStorageNotFound, downloadOwnObject: pembantu unduh.
 * - loadExtensionDocument(db, args): fungsi utama.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Bagaimana mencegah pengguna mengunduh berkas orang lain? Path dari profil harus tepat dua segmen `<user_id>/<jenis>-<angka>.<ekstensi>` dengan segmen pertama sama dengan id pengguna; selain itu null (404).
 * 2. Kenapa ada batas 5 MB? Mencegah memori server dan koneksi ekstensi kewalahan; ukuran Blob diperiksa SEBELUM byte dibaca, jadi berkas besar tidak pernah dimuat ke memori.
 * 3. Kenapa surat lamaran dibuat PDF di server? Teks yang disetujui pengguna tersimpan sebagai teks; membuat PDF saat diminta memastikan berkas sama dengan teks yang disetujui.
 */
// `buildCoverLetterPdf(teks, { title })` dari cover-letter-pdf.ts: membuat PDF sederhana dari teks surat lamaran (mengembalikan Buffer).
import { buildCoverLetterPdf } from './cover-letter-pdf.js'
// Daftar jenis berkas yang sah (resume, cover_letter, transcript, portfolio) dan tipenya.
import { EXT_FILE_KINDS, type ExtFileKind } from './extension-file-targets.js'
// Kelas galat dengan status HTTP dan kode mesin; dipetakan rute menjadi jawaban JSON.
import { ExtensionRunnerError } from './extension-runner.js'
// `ownResumePath(nilai, userId)` mengembalikan path CV hanya bila berbentuk milik pengguna itu (selain itu null); `RESUME_BUCKET` = nama bucket Storage privat tempat berkas disimpan.
import { ownResumePath, RESUME_BUCKET } from './resume-file.service.js'
// Tipe klien database sempit (hanya tipe; hilang saat kompilasi).
import type { GuardDb } from './queue-guard.js'

/**
 * Berkas lamaran untuk Ekstensi Browser Applify (`GET /api/extension/documents/:approvalId/:kind`).
 *
 * Ekstensi tidak punya izin host Supabase, jadi berkas lewat backend. Server membaca bucket privat `resumes`
 * dengan service role (melewati RLS), karena itu sebuah path dipercaya hanya bila bentuknya persis yang ditulis
 * frontend dan berada di folder pengguna itu sendiri. Path lain tidak pernah diunduh (aturan yang sama dengan worker:
 * `worker/src/lib/profileDocuments.ts`, `worker/src/lib/resumeFile.ts`).
 *
 * Isi tiap jenis:
 *   - resume: CV di `profiles.resume_url` (pdf, doc, docx);
 *   - cover_letter: PDF dibuat dari `approval_requests.cover_letter` (teks yang disetujui), nol dependensi;
 *   - transcript / portfolio: `profiles.transcript_url` / `profiles.portfolio_file_url`.
 * Teks galat storage atau database tidak pernah ikut ke klien.
 */

// Batas ukuran berkas: 5 * 1024 * 1024 byte = 5 MB. `DOWNLOAD_TIMEOUT_MS`: batas waktu unduh dari Storage, 20 detik (`20_000` ms).
export const EXT_DOCUMENT_MAX_BYTES = 5 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 20_000

// Type guard: true bila `v` string dan ada di `EXT_FILE_KINDS`. Dipakai rute memvalidasi parameter `:kind` di URL.
export const isExtDocumentKind = (v: unknown): v is ExtFileKind => typeof v === 'string' && (EXT_FILE_KINDS as readonly string[]).includes(v)

// ExtensionDocument: hasil: `bytes` (isi berkas), `contentType` (tipe MIME), `filename` (ASCII bersih `[A-Za-z0-9._-]`, aman untuk header `Content-Disposition`).
export interface ExtensionDocument {
  bytes: Buffer
  contentType: string
  /** ASCII bersih (`[A-Za-z0-9._-]`), aman untuk `Content-Disposition`. */
  filename: string
}

// Peta ekstensi berkas -> tipe MIME (pdf, doc, docx). `Record<string, string>` = kamus string ke string.
const CONTENT_TYPE: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

// attachmentFileName: membuat nama berkas yang terlihat perekrut: "Budi Santoso" + suffix "Resume" + ekstensi "pdf" menjadi "Budi-Santoso-Resume.pdf".
//
// Langkah: nama dinormalkan NFKD dan tanda aksen dibuang (blok U+0300 sampai U+036F); rangkaian karakter selain A-Z a-z 0-9 menjadi satu `-` (`/[^A-Za-z0-9]+/g`); `-` di awal/akhir dibuang (`/^-+|-+$/g`); dipotong 40 karakter; `-` yang tersisa di akhir dibuang lagi.
// Bila nama kosong, hasilnya hanya `<suffix>.<ext>`. ASCII saja, tanpa karakter jalur (cegah path traversal dan injeksi header).
/** Nama berkas yang terlihat perekrut: "Budi Santoso" -> "Budi-Santoso-<suffix>.<ext>". ASCII saja, tanpa karakter jalur. */
export function attachmentFileName(applicantName: unknown, suffix: string, ext: string): string {
  const name = String(applicantName ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return `${name ? `${name}-` : ''}${suffix}.${ext}`
}

// parseProfileDocumentPath: memvalidasi path dokumen opsional profil (transkrip atau portofolio).
//
// Parameter: `kind`, `value` (nilai kolom profil), `userId`. Nilai kembali: `{ path, ext }` atau null. Path sah: tepat dua segmen `<user_id>/<kind>-<angka 1-16 digit>.<pdf|doc|docx>`.
// Regex `^transcript-\d{1,16}\.(pdf|doc|docx)$` dibangun dari `kind`. URL, subfolder, folder pengguna lain, `..`, atau jenis lain (CV di kolom transkrip) menghasilkan null.
/**
 * Path dokumen opsional profil: tepat dua segmen `<user_id>/<kind>-<angka>.<pdf|doc|docx>` untuk jenis yang diminta.
 * URL, subfolder, folder pengguna lain, `..`, atau jenis lain (CV di kolom transkrip) menghasilkan null.
 */
export function parseProfileDocumentPath(kind: 'transcript' | 'portfolio', value: unknown, userId: string): { path: string; ext: string } | null {
  if (typeof value !== 'string' || typeof userId !== 'string' || !userId) return null
  const parts = value.split('/')
  if (parts.length !== 2 || parts[0] !== userId) return null
  const m = new RegExp(`^${kind}-\\d{1,16}\\.(pdf|doc|docx)$`).exec(parts[1])
  return m ? { path: value, ext: m[1] } : null
}

// StorageDb: klien database yang boleh punya `storage.from(bucket).download(path)` (Supabase Storage). `GuardDb & {...}` = gabungan tipe (intersection).
type StorageDb = GuardDb & {
  storage?: {
    from(bucket: string): { download(path: string): Promise<{ data: Blob | null; error: any }> }
  }
}

// withTimeout: membatasi waktu sebuah Promise. `Promise.race([p, pewaktu])` = ambil yang selesai lebih dulu; pewaktu menolak dengan `TimeoutError` setelah `ms`; `.finally(() => clearTimeout(timer))` membersihkan pewaktu agar tidak bocor. Generik `<T>` = tipe hasil `p` dipertahankan.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

// Pembuat galat standar 404 `document_not_found` dan 413 `too_large` (pesan tetap, tidak membocorkan detail).
const notFound = () => new ExtensionRunnerError(404, 'document_not_found', 'Berkas tidak ditemukan')
const tooLarge = () => new ExtensionRunnerError(413, 'too_large', 'Berkas lebih besar dari 5 MB')

// isStorageNotFound: true bila galat Storage berarti objek tidak ada (status 404, atau pesan memuat "not found"; regex `not.?found` menerima "not found", "not_found", "notfound"). Teks galat tidak pernah diteruskan ke klien.
/** Objek storage tidak ada (404 dari Storage) atau galat lain. Teks galat tidak pernah diteruskan. */
const isStorageNotFound = (err: any): boolean =>
  String(err?.statusCode) === '404' || err?.status === 404 || /not.?found/i.test(String(err?.message ?? ''))

// downloadOwnObject: mengunduh satu objek dari bucket Storage dengan pengaman.
//
// Langkah: (1) klien harus punya `storage` (503 `storage_unavailable`); (2) unduh dengan batas 20 detik; galat 404 jadi 404, galat lain jadi 502 `storage_failed` (galat internal dibungkus agar teks asli tidak bocor);
// (3) data kosong = 404; (4) cek `data.size` SEBELUM membaca byte: tidak terhingga = 502, <= 0 = 404, > 5 MB = 413; (5) baca ke Buffer dan cek ulang panjangnya.
// Efek samping: membaca Storage (jaringan). Kalau diubah: bila cek ukuran sebelum membaca dihapus, berkas raksasa bisa dimuat penuh ke memori server.
async function downloadOwnObject(db: StorageDb, bucket: string, objectPath: string): Promise<Buffer> {
  if (!db.storage || typeof db.storage.from !== 'function') {
    throw new ExtensionRunnerError(503, 'storage_unavailable', 'Penyimpanan berkas belum siap')
  }
  let data: Blob | null
  try {
    const res = await withTimeout(db.storage.from(bucket).download(objectPath), DOWNLOAD_TIMEOUT_MS)
    if (res.error) {
      if (isStorageNotFound(res.error)) throw notFound()
      throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')
    }
    data = res.data
  } catch (err) {
    if (err instanceof ExtensionRunnerError) throw err
    throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')
  }
  if (!data) throw notFound()
  // Blob.size diketahui sebelum byte dibaca: objek terlalu besar tidak pernah dimuat ke memori.
  const declared = Number(data.size)
  if (!Number.isFinite(declared)) throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')
  if (declared <= 0) throw notFound()
  if (declared > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()
  const buf = Buffer.from(await data.arrayBuffer())
  if (buf.length === 0) throw notFound()
  if (buf.length > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()
  return buf
}

// loadExtensionDocument: memuat satu berkas untuk persetujuan yang SUDAH diverifikasi pemanggil (pemilik, status approved).
//
// Parameter: `db`, `args` ({ userId, kind, approval (baris approval_requests) }). Nilai kembali: `ExtensionDocument`.
// Langkah:
// 1. Baca profil pengguna (`SELECT * FROM profiles WHERE id = ?`). Gagal baca: untuk surat lamaran diabaikan (nama pelamar hanya hiasan nama berkas); jenis lain galat 500 `profile_lookup_failed`.
// 2. `cover_letter`: ambil teks dari `approval.cover_letter` (kosong = 404), buat nama berkas dan judul PDF, bangun PDF lewat `buildCoverLetterPdf`, cek ukuran.
// 3. `resume`: path CV dari `profiles.resume_url` (`ownResumePath`), ekstensi dari path (bawaan pdf), unduh dari bucket.
// 4. `transcript`/`portfolio`: path dari `profiles.transcript_url` / `profiles.portfolio_file_url`, divalidasi `parseProfileDocumentPath`, unduh.
// Galat: berkas tidak ada 404, terlalu besar 413, storage bermasalah 502/503. Efek samping: membaca database dan Storage; tidak menulis apa pun.
/**
 * Berkas `kind` untuk persetujuan yang sudah diverifikasi pemanggil (`verifyExtensionApproval`: pemilik, status approved).
 * `approval` adalah baris `approval_requests` milik pengguna itu.
 */
export async function loadExtensionDocument(
  db: StorageDb,
  args: { userId: string; kind: ExtFileKind; approval: Record<string, any> }
): Promise<ExtensionDocument> {
  const { userId, kind, approval } = args

  let profile: Record<string, any> | null = null
  try {
    const { data, error } = await db.from('profiles').select('*').eq('id', userId).maybeSingle()
    if (error) throw new Error('profile')
    profile = data ?? null
  } catch {
    // Nama pelamar hanya hiasan pada nama berkas surat lamaran; jenis lain butuh path dari profil.
    if (kind !== 'cover_letter') throw new ExtensionRunnerError(500, 'profile_lookup_failed', 'Gagal membaca profil')
  }
  const applicantName = profile?.full_name

  if (kind === 'cover_letter') {
    const text = typeof approval.cover_letter === 'string' ? approval.cover_letter.trim() : ''
    if (!text) throw notFound()
    const filename = attachmentFileName(applicantName, 'Cover-Letter', 'pdf')
    const title = filename === 'Cover-Letter.pdf' ? 'Cover Letter' : `Cover Letter - ${filename.replace(/-Cover-Letter\.pdf$/, '').replace(/-/g, ' ')}`
    const bytes = buildCoverLetterPdf(text, { title })
    if (bytes.length > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()
    return { bytes, contentType: CONTENT_TYPE.pdf, filename }
  }

  if (kind === 'resume') {
    const path = ownResumePath(profile?.resume_url, userId)
    if (!path) throw notFound()
    // `?.[1]` mengambil grup tangkapan pertama bila regex cocok (`?.` aman bila tidak cocok); `?? 'pdf'` memakai pdf bila tidak ada ekstensi dikenal.
    const ext = /\.(pdf|doc|docx)$/i.exec(path)?.[1].toLowerCase() ?? 'pdf'
    const bytes = await downloadOwnObject(db, RESUME_BUCKET, path)
    return { bytes, contentType: CONTENT_TYPE[ext], filename: attachmentFileName(applicantName, 'Resume', ext) }
  }

  const stored = kind === 'transcript' ? profile?.transcript_url : profile?.portfolio_file_url
  const parsed = parseProfileDocumentPath(kind, stored, userId)
  if (!parsed) throw notFound()
  const bytes = await downloadOwnObject(db, RESUME_BUCKET, parsed.path)
  return {
    bytes,
    contentType: CONTENT_TYPE[parsed.ext],
    filename: attachmentFileName(applicantName, kind === 'transcript' ? 'Transcript' : 'Portfolio', parsed.ext),
  }
}
