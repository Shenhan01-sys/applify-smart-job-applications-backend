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
const DOWNLOAD_TIMEOUT_MS = 20_000  // batas waktu unduhan 20 detik

// Type guard: true bila `v` string dan ada di `EXT_FILE_KINDS`. Dipakai rute memvalidasi parameter `:kind` di URL.
export const isExtDocumentKind = (v: unknown): v is ExtFileKind => typeof v === 'string' && (EXT_FILE_KINDS as readonly string[]).includes(v)

// ExtensionDocument: hasil: `bytes` (isi berkas), `contentType` (tipe MIME), `filename` (ASCII bersih `[A-Za-z0-9._-]`, aman untuk header `Content-Disposition`).
export interface ExtensionDocument {
  bytes: Buffer  // isi berkas (byte)
  contentType: string  // tipe MIME
  /** ASCII bersih (`[A-Za-z0-9._-]`), aman untuk `Content-Disposition`. */
  filename: string
}

// Peta ekstensi berkas -> tipe MIME (pdf, doc, docx). `Record<string, string>` = kamus string ke string.
const CONTENT_TYPE: Record<string, string> = {
  pdf: 'application/pdf',  // PDF
  doc: 'application/msword',  // Word lama
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',  // Word modern
}

// attachmentFileName: membuat nama berkas yang terlihat perekrut: "Budi Santoso" + suffix "Resume" + ekstensi "pdf" menjadi "Budi-Santoso-Resume.pdf".
//
// Langkah: nama dinormalkan NFKD dan tanda aksen dibuang (blok U+0300 sampai U+036F); rangkaian karakter selain A-Z a-z 0-9 menjadi satu `-` (`/[^A-Za-z0-9]+/g`); `-` di awal/akhir dibuang (`/^-+|-+$/g`); dipotong 40 karakter; `-` yang tersisa di akhir dibuang lagi.
// Bila nama kosong, hasilnya hanya `<suffix>.<ext>`. ASCII saja, tanpa karakter jalur (cegah path traversal dan injeksi header).
/** Nama berkas yang terlihat perekrut: "Budi Santoso" -> "Budi-Santoso-<suffix>.<ext>". ASCII saja, tanpa karakter jalur. */
export function attachmentFileName(applicantName: unknown, suffix: string, ext: string): string {
  const name = String(applicantName ?? '')  // nama pelamar menjadi teks (kosong bila tidak ada)
    .normalize('NFKD')  // pecah huruf beraksen menjadi huruf + tanda diakritik (NFKD)
    .replace(/[̀-ͯ]/g, '')  // buang tanda diakritik
    .replace(/[^A-Za-z0-9]+/g, '-')  // karakter selain huruf dan angka menjadi tanda hubung
    .replace(/^-+|-+$/g, '')  // buang tanda hubung di awal dan akhir
    .slice(0, 40)  // paling panjang 40 karakter
    .replace(/-+$/g, '')  // buang tanda hubung sisa di akhir
  return `${name ? `${name}-` : ''}${suffix}.${ext}`  // nama berkas: nama (bila ada) + akhiran + ekstensi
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
  if (typeof value !== 'string' || typeof userId !== 'string' || !userId) return null  // nilai dan id pengguna harus string; id tidak boleh kosong
  const parts = value.split('/')  // path berbentuk `<userId>/<berkas>`
  if (parts.length !== 2 || parts[0] !== userId) return null  // harus tepat dua bagian, dan bagian pertama = id pengguna
  const m = new RegExp(`^${kind}-\\d{1,16}\\.(pdf|doc|docx)$`).exec(parts[1])  // nama berkas: `<jenis>-<angka>.pdf|doc|docx`
  return m ? { path: value, ext: m[1] } : null  // cocok: path dan ekstensi; tidak cocok: null
}

// StorageDb: klien database yang boleh punya `storage.from(bucket).download(path)` (Supabase Storage). `GuardDb & {...}` = gabungan tipe (intersection).
type StorageDb = GuardDb & {
  storage?: {  // penyimpanan berkas (Supabase Storage), opsional
    from(bucket: string): { download(path: string): Promise<{ data: Blob | null; error: any }> }  // unduh objek dari bucket (hasil Blob atau galat)
  }
}

// withTimeout: membatasi waktu sebuah Promise. `Promise.race([p, pewaktu])` = ambil yang selesai lebih dulu; pewaktu menolak dengan `TimeoutError` setelah `ms`; `.finally(() => clearTimeout(timer))` membersihkan pewaktu agar tidak bocor. Generik `<T>` = tipe hasil `p` dipertahankan.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout  // pewaktu pembatas waktu
  return Promise.race([  // balapan: janji asli melawan pewaktu
    p,  // janji asli
    new Promise<never>((_, reject) => {  // pewaktu: menolak setelah `ms`
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms)  // galat bernama `TimeoutError`
    }),
  ]).finally(() => clearTimeout(timer))  // bersihkan pewaktu apa pun hasilnya
}

// Pembuat galat standar 404 `document_not_found` dan 413 `too_large` (pesan tetap, tidak membocorkan detail).
const notFound = () => new ExtensionRunnerError(404, 'document_not_found', 'Berkas tidak ditemukan')
const tooLarge = () => new ExtensionRunnerError(413, 'too_large', 'Berkas lebih besar dari 5 MB')  // 413: berkas lebih besar dari 5 MB

// isStorageNotFound: true bila galat Storage berarti objek tidak ada (status 404, atau pesan memuat "not found"; regex `not.?found` menerima "not found", "not_found", "notfound"). Teks galat tidak pernah diteruskan ke klien.
/** Objek storage tidak ada (404 dari Storage) atau galat lain. Teks galat tidak pernah diteruskan. */
const isStorageNotFound = (err: any): boolean =>
  String(err?.statusCode) === '404' || err?.status === 404 || /not.?found/i.test(String(err?.message ?? ''))  // status 404 (dua bentuk) atau pesan "not found"

// downloadOwnObject: mengunduh satu objek dari bucket Storage dengan pengaman.
//
// Langkah: (1) klien harus punya `storage` (503 `storage_unavailable`); (2) unduh dengan batas 20 detik; galat 404 jadi 404, galat lain jadi 502 `storage_failed` (galat internal dibungkus agar teks asli tidak bocor);
// (3) data kosong = 404; (4) cek `data.size` SEBELUM membaca byte: tidak terhingga = 502, <= 0 = 404, > 5 MB = 413; (5) baca ke Buffer dan cek ulang panjangnya.
// Efek samping: membaca Storage (jaringan). Kalau diubah: bila cek ukuran sebelum membaca dihapus, berkas raksasa bisa dimuat penuh ke memori server.
async function downloadOwnObject(db: StorageDb, bucket: string, objectPath: string): Promise<Buffer> {
  if (!db.storage || typeof db.storage.from !== 'function') {  // klien Storage tidak tersedia: 503
    throw new ExtensionRunnerError(503, 'storage_unavailable', 'Penyimpanan berkas belum siap')  // pesan tetap
  }
  let data: Blob | null  // isi berkas
  try {  // unduh dengan batas waktu
    const res = await withTimeout(db.storage.from(bucket).download(objectPath), DOWNLOAD_TIMEOUT_MS)  // unduh dengan batas waktu
    if (res.error) {  // galat dari Storage
      if (isStorageNotFound(res.error)) throw notFound()  // objek tidak ada: 404
      throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')  // galat lain: 502 tanpa detail
    }
    data = res.data  // ambil isi
  } catch (err) {  // galat saat unduh (termasuk waktu habis)
    if (err instanceof ExtensionRunnerError) throw err  // galat sendiri dilempar apa adanya
    throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')  // selain itu: 502
  }
  if (!data) throw notFound()  // tanpa isi: 404
  // Blob.size diketahui sebelum byte dibaca: objek terlalu besar tidak pernah dimuat ke memori.
  const declared = Number(data.size)
  if (!Number.isFinite(declared)) throw new ExtensionRunnerError(502, 'storage_failed', 'Gagal mengambil berkas dari penyimpanan')  // ukuran tidak terbaca: 502
  if (declared <= 0) throw notFound()  // ukuran nol: 404
  if (declared > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()  // melebihi batas: 413 (sebelum byte dibaca)
  const buf = Buffer.from(await data.arrayBuffer())  // baca isi ke memori
  if (buf.length === 0) throw notFound()  // kosong: 404
  if (buf.length > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()  // melebihi batas: 413
  return buf  // kembalikan byte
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
  db: StorageDb,  // klien database dan Storage
  args: { userId: string; kind: ExtFileKind; approval: Record<string, any> }  // pemilik, jenis berkas, dan persetujuan yang sudah diverifikasi pemanggil
): Promise<ExtensionDocument> {  // hasil: byte, tipe MIME, nama berkas
  const { userId, kind, approval } = args  // pecah argumen

  let profile: Record<string, any> | null = null  // baris profil pengguna
  try {  // coba baca profil
    // Padanan SQL: `SELECT * FROM profiles WHERE id = ? LIMIT 1`.
    const { data, error } = await db.from('profiles').select('*').eq('id', userId).maybeSingle()
    if (error) throw new Error('profile')  // galat database
    profile = data ?? null  // simpan profil (null bila tidak ada)
  } catch {  // gagal membaca profil
    // Nama pelamar hanya hiasan pada nama berkas surat lamaran; jenis lain butuh path dari profil.
    if (kind !== 'cover_letter') throw new ExtensionRunnerError(500, 'profile_lookup_failed', 'Gagal membaca profil')
  }  // surat lamaran boleh tanpa profil
  const applicantName = profile?.full_name  // nama pelamar dari profil

  if (kind === 'cover_letter') {  // jenis surat lamaran
    const text = typeof approval.cover_letter === 'string' ? approval.cover_letter.trim() : ''  // teks dari persetujuan, spasi dibuang
    if (!text) throw notFound()  // kosong: 404
    const filename = attachmentFileName(applicantName, 'Cover-Letter', 'pdf')  // nama berkas surat lamaran
    const title = filename === 'Cover-Letter.pdf' ? 'Cover Letter' : `Cover Letter - ${filename.replace(/-Cover-Letter\.pdf$/, '').replace(/-/g, ' ')}`  // judul PDF diambil dari nama berkas
    const bytes = buildCoverLetterPdf(text, { title })  // buat PDF dari teks
    if (bytes.length > EXT_DOCUMENT_MAX_BYTES) throw tooLarge()  // terlalu besar: 413
    return { bytes, contentType: CONTENT_TYPE.pdf, filename }  // kembalikan PDF
  }

  if (kind === 'resume') {  // jenis CV
    const path = ownResumePath(profile?.resume_url, userId)  // path CV milik pengguna
    if (!path) throw notFound()  // bukan milik pengguna atau kosong: 404
    // `?.[1]` mengambil grup tangkapan pertama bila regex cocok (`?.` aman bila tidak cocok); `?? 'pdf'` memakai pdf bila tidak ada ekstensi dikenal.
    const ext = /\.(pdf|doc|docx)$/i.exec(path)?.[1].toLowerCase() ?? 'pdf'
    const bytes = await downloadOwnObject(db, RESUME_BUCKET, path)  // unduh CV dari bucket privat
    return { bytes, contentType: CONTENT_TYPE[ext], filename: attachmentFileName(applicantName, 'Resume', ext) }  // kembalikan CV
  }

  const stored = kind === 'transcript' ? profile?.transcript_url : profile?.portfolio_file_url  // transkrip atau portofolio: path dari profil
  const parsed = parseProfileDocumentPath(kind, stored, userId)  // validasi path
  if (!parsed) throw notFound()  // tidak sah: 404
  const bytes = await downloadOwnObject(db, RESUME_BUCKET, parsed.path)  // unduh dari bucket
  return {  // kembalikan berkas
    bytes,  // byte
    contentType: CONTENT_TYPE[parsed.ext],  // tipe MIME sesuai ekstensi
    filename: attachmentFileName(applicantName, kind === 'transcript' ? 'Transcript' : 'Portfolio', parsed.ext),  // nama berkas dengan nama pelamar
  }
}
