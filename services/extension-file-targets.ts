/**
 * services/extension-file-targets.ts: menentukan kolom unggah berkas (`<input type=file>`) mana yang menerima berkas apa (CV, surat lamaran, transkrip, portofolio).
 *
 * PERAN FILE
 * Formulir lamaran sering punya beberapa kolom unggah. Ekstensi melaporkan semua kontrol berkas; file ini mencocokkan tiap kontrol dengan jenis berkas lewat petunjuk dari atribut `name`/`id` (didahulukan) lalu label.
 * Urutan pencocokan tetap: CV, surat lamaran, transkrip, portofolio; satu kontrol tidak dipakai untuk dua jenis. Bila tidak ada kontrol yang jelas menyebut CV, kontrol berkas pertama yang masih bebas dan bukan kolom gambar dipakai untuk CV.
 * Ada juga `isUploadRestrictionText` untuk mengenali teks petunjuk batas unggahan ("Max 5MB") agar tidak dianggap pertanyaan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (`planFileTargets`, `isUploadRestrictionText`, tipe `ExtFileTarget`), services/extension-documents.ts (`EXT_FILE_KINDS`, `ExtFileKind`), dan services/extension-runner.ts. Semua melayani api/routes/extension.ts.
 * - Aturan pencarian disalin dari `worker/src/lib/formFill.ts` (`findResumeRef`, `findCoverLetterRef`, `findTranscriptRef`, `findPortfolioRef`), dengan satu beda: kontrol di sini sudah pasti `file` sehingga kata "upload" pada label tidak lagi disyaratkan.
 * - Mengimpor TIPE `SanitizedExtControl` dari extension-planner.ts (hanya tipe).
 * - Bagian bertanda STATUS ... BEKU (UAT-034) sudah lolos uji end-to-end: kodenya tidak boleh diubah.
 *
 * ANALOGI LARAVEL
 * Mirip helper yang memetakan nama field `<input type=file name="...">` ke aturan penyimpanan (`$request->file('cv')`), tetapi di sini nama fieldnya tidak diketahui sehingga ditebak dari teks (heuristik regex).
 *
 * DAFTAR ISI
 * - ExtFileKind, EXT_FILE_KINDS, ExtFileTarget, FileControl, Candidate: tipe dan daftar jenis.
 * - norm: normalisasi teks. RESUME_*, COVER_*, TRANSCRIPT_*, PORTFOLIO_*, IMAGE_ONLY_NAME: regex pencocokan.
 * - pick(candidates, hintRe, nameRe): memilih kandidat.
 * - planFileTargets(controls): fungsi utama.
 * - UPLOAD_RESTRICTION_RE, isUploadRestrictionText(raw): pengenal teks batas unggahan.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa atribut `name`/`id` didahulukan daripada label? Atribut teknis lebih stabil dan spesifik daripada teks label yang bebas.
 * 2. Apa yang terjadi bila tidak ada kolom berlabel CV? CV dipasang ke kolom berkas wajib pertama yang bukan kolom gambar (foto/logo), supaya CV tidak masuk ke kolom foto.
 * 3. Kenapa dropzone pengisian otomatis situs (pengurai CV SmartRecruiters) diabaikan? Memasukkan CV ke sana membuka editor sendiri milik situs; CV harus masuk ke kolom CV wajib.
 */
// Hanya tipe (hilang saat kompilasi): bentuk satu kontrol formulir yang sudah dibersihkan, dari extension-planner.ts.
import type { SanitizedExtControl } from './extension-planner.js'

/**
 * Rencana berkas untuk Ekstensi Browser Applify: kontrol `<input type=file>` mana yang menerima berkas apa.
 *
 * Aturan pencarian disalin dari `worker/src/lib/formFill.ts` (`findResumeRef`, `findCoverLetterRef`,
 * `findTranscriptRef`, `findPortfolioRef`): petunjuk dari atribut `name` dan `id` didahulukan, baru label.
 * Urutannya sama (CV, surat lamaran, transkrip, portofolio) dan satu kontrol tidak pernah dipakai untuk dua jenis berkas.
 * Beda dengan worker: kontrol di sini sudah pasti `file`, jadi kata "upload" pada label tidak lagi disyaratkan.
 */

// Empat jenis berkas yang dikenal: resume (CV), cover_letter (surat lamaran), transcript (transkrip nilai), portfolio.
export type ExtFileKind = 'resume' | 'cover_letter' | 'transcript' | 'portfolio'
// Daftar jenis berkas sebagai array read-only (`readonly ExtFileKind[]`), dipakai pemanggil untuk iterasi dan validasi.
export const EXT_FILE_KINDS: readonly ExtFileKind[] = ['resume', 'cover_letter', 'transcript', 'portfolio']

// ExtFileTarget: hasil: `controlId` (id kontrol dari ekstensi) dan `kind` (jenis berkas yang harus dipasang).
export interface ExtFileTarget {
  controlId: string  // id kontrol dari ekstensi
  kind: ExtFileKind  // jenis berkas yang dipasang
}

// FileControl: bentuk kontrol berkas: `Pick<SanitizedExtControl, ...>` mengambil beberapa properti, ditambah `elementId`, `required` (wajib), dan `autofillHelper` (dropzone pengisian otomatis milik situs) yang opsional.
type FileControl = Pick<SanitizedExtControl, 'controlId' | 'kind' | 'label' | 'groupLabel' | 'name' | 'placeholder'> & {
  elementId?: string  // id elemen DOM
  required?: boolean  // wajib diisi
  autofillHelper?: boolean  // dropzone pengisian otomatis milik situs
}

// norm: menormalkan teks agar `\b` bekerja pada `cover_letter` dan `coverLetter`. Langkah: pisahkan camelCase (`([a-z\d])([A-Z])` -> "$1 $2", huruf kecil/angka diikuti huruf besar disisipi spasi);
// pisahkan singkatan di depan kata (`([A-Z]+)([A-Z][a-z])` -> "$1 $2", mis. "CVFile" -> "CV File"); huruf kecil; ganti pemisah `_ - . / [ ] :` dengan spasi; rapatkan spasi; `trim`.
/** Huruf kecil, camelCase dan pemisah (`_ - . / [ ] :`) menjadi spasi supaya `\b` bekerja pada `cover_letter` dan `coverLetter`. */
function norm(raw: string): string {
  return String(raw ?? '')  // teks menjadi string
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')  // pisahkan camelCase
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')  // pisahkan singkatan di depan kata
    .toLowerCase()  // huruf kecil
    .replace(/[_\-./[\]:]+/g, ' ')  // pemisah menjadi spasi
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi tepi
}

// Pola CV untuk petunjuk teknis (name/id): kata utuh "resume" atau "cv". `RESUME_NAME` (baris berikut) dipakai untuk teks label dan juga menerima "curriculum vitae".
const RESUME_HINT = /\b(?:resume|cv)\b/
const RESUME_NAME = /\b(?:resume|cv|curriculum vitae)\b/  // nama CV pada label

// Pola surat lamaran: "cover letter" yang TIDAK diikuti "text/body/content" (lookahead negatif `(?! (?:text|body|content))`, agar kolom isi surat tidak dikira unggah berkas). `COVER_NAME` menerima juga "surat lamaran", "motivation letter", "letter of motivation" (`cover\s*letter` = spasi opsional).
const COVER_HINT = /\bcover letter\b(?! (?:text|body|content))/
const COVER_NAME = /cover\s*letter|surat\s+lamaran|motivation(?:al)?\s+letter|letter\s+of\s+motivation/  // nama surat lamaran pada label

// Pola transkrip: "transcript(s)" atau "transkrip" yang TIDAK diikuti url/link/site/website/text. `TRANSCRIPT_NAME` menambah: academic record(s), grade report(s), "rekap/rekapitulasi/daftar/file/berkas nilai", "kartu hasil studi", "khs".
const TRANSCRIPT_HINT = /\b(?:transcripts?|transkrip)\b(?! (?:url|link|site|website|text))/
const TRANSCRIPT_NAME = /transcript|transkrip|academic\s+records?|grade\s+reports?|(?:rekap(?:itulasi)?|daftar|file|berkas)\s+nilai|kartu\s+hasil\s+studi|\bkhs\b/  // nama transkrip pada label

// Pola portofolio: "portfolio" atau "portofolio" (`porto?folio`: huruf o kedua opsional) tidak diikuti url/link/site/website/text. `PORTFOLIO_NAME` menambah "work sample(s)".
const PORTFOLIO_HINT = /\bporto?folio\b(?! (?:url|link|site|website|text))/
const PORTFOLIO_NAME = /porto?folio|work\s+samples?/  // nama portofolio pada label

// IMAGE_ONLY_NAME: kata penanda kolom gambar (photo, foto, picture, image, avatar, headshot, logo, selfie): kolom ini tidak pernah menerima CV lewat jalur cadangan.
/** Kolom unggah gambar (foto, logo): tidak pernah menerima CV lewat jalur cadangan. */
const IMAGE_ONLY_NAME = /\b(?:photo|foto|picture|image|avatar|headshot|logo|selfie)\b/

// Candidate: kontrol beserta dua teks yang sudah dinormalkan: `hint` (dari name + elementId) dan `text` (dari label + groupLabel + placeholder).
interface Candidate {
  c: FileControl  // kontrol
  hint: string  // teks petunjuk teknis (name + id)
  text: string  // teks yang dibaca pengguna (label, grup, placeholder)
}

// pick: memilih kandidat pertama yang cocok `hintRe` pada `hint`; bila tidak ada, yang pertama cocok `nameRe` pada `text`; bila tidak ada, null. Operator `??` menerapkan urutan prioritas itu.
function pick(candidates: Candidate[], hintRe: RegExp, nameRe: RegExp): Candidate | null {
  return candidates.find((x) => hintRe.test(x.hint)) ?? candidates.find((x) => nameRe.test(x.text)) ?? null  // cocok petunjuk teknis dulu, lalu cocok teks; tidak ada: null
}

// planFileTargets: memetakan kontrol berkas ke jenis berkas.
//
// Parameter: `controls` (daftar kontrol bertipe `readonly FileControl[]`). Nilai kembali: array `ExtFileTarget` dengan urutan resume, cover_letter, transcript, portfolio (hanya yang ketemu). Fungsi murni.
// Langkah kerja:
// 1. Ambil kandidat: kontrol `kind === 'file'` yang bukan dropzone pengisian otomatis situs (`autofillHelper !== true`); hitung `hint` dan `text`.
// 2. Untuk tiap jenis berurutan, `take` memilih kandidat lewat `pick`, mencatat hasil, dan MENGELUARKAN kandidat itu dari `rest` supaya tidak dipakai dua kali.
// 3. Bila tidak ada CV yang ketemu: kandidat cadangan = kolom bukan gambar; yang wajib (`required === true`) didahulukan, kalau tidak ada yang pertama. Cadangan ditaruh paling depan (`unshift`) sebagai CV.
// Kalau diubah: mengubah urutan `take` mengubah siapa yang kalah bila satu kontrol cocok dua jenis; menghapus filter gambar membuat CV bisa terpasang ke kolom foto.
/**
 * Kontrol berkas -> jenis berkas yang cocok. Kontrol tanpa kecocokan tidak dilaporkan, kecuali CV: bila tidak ada
 * kontrol yang menyebut CV, kontrol berkas pertama yang belum terpakai dan bukan kolom gambar dipakai untuk CV
 * (perilaku lama `fileControlId`). Urutan hasil: resume, cover_letter, transcript, portfolio.
 */
export function planFileTargets(controls: readonly FileControl[]): ExtFileTarget[] {
  // STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
  // Dropzone pengisian otomatis milik situs (pengurai CV SmartRecruiters "apply with resume", tidak wajib) tidak pernah menjadi
  // target berkas, juga bukan sebagai cadangan CV: CV masuk ke kolom CV yang wajib, bukan ke pengurai yang lalu membuka editor sendiri.
  let rest: Candidate[] = controls
    .filter((c) => c.kind === 'file' && c.autofillHelper !== true)  // hanya kontrol berkas, bukan dropzone pengisian otomatis
    .map((c) => ({  // bentuk kandidat
      c,  // kontrol
      hint: norm(`${c.name ?? ''} ${c.elementId ?? ''}`),  // teks petunjuk teknis
      text: norm(`${c.label ?? ''} ${c.groupLabel ?? ''} ${c.placeholder ?? ''}`),  // teks yang dibaca pengguna
    }))

  const out: ExtFileTarget[] = []  // daftar target hasil
  // Fungsi pembantu `take(kind, found)`: bila ada `found`, tambah ke hasil `out`, buang dari `rest` (`filter((x) => x !== found)`), dan kembalikan true; bila tidak, false. Mengubah variabel `rest` dan `out` di luarnya (closure).
  const take = (kind: ExtFileKind, found: Candidate | null): boolean => {
    if (!found) return false  // tidak ditemukan: false
    out.push({ controlId: found.c.controlId, kind })  // catat target
    rest = rest.filter((x) => x !== found)  // buang dari sisa kandidat
    return true  // ditemukan: true
  }

  const resumeFound = take('resume', pick(rest, RESUME_HINT, RESUME_NAME))  // CV dulu
  take('cover_letter', pick(rest, COVER_HINT, COVER_NAME))  // surat lamaran
  take('transcript', pick(rest, TRANSCRIPT_HINT, TRANSCRIPT_NAME))  // transkrip
  take('portfolio', pick(rest, PORTFOLIO_HINT, PORTFOLIO_NAME))  // portofolio

  // Jalur cadangan hanya bila CV belum ditemukan lewat petunjuk/label.
  if (!resumeFound) {
    // STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
    // Kolom berkas yang wajib didahulukan atas yang opsional: CV yang tidak berlabel jelas masuk ke kolom yang memang menuntutnya.
    const usable = rest.filter((x) => !IMAGE_ONLY_NAME.test(x.text) && !IMAGE_ONLY_NAME.test(x.hint))
    const fallback = usable.find((x) => x.c.required === true) ?? usable[0] ?? null  // cadangan: kolom wajib dulu, lalu kolom pertama yang bukan gambar
    if (fallback) {  // ada cadangan
      out.unshift({ controlId: fallback.c.controlId, kind: 'resume' })  // taruh paling depan sebagai CV
    }
  }
  return out  // kembalikan target
}

// Regex UPLOAD_RESTRICTION_RE: mengenali teks petunjuk batas unggahan. Dua alternatif dipisah `|`: (1) `^\(?\s*...\d+(?:[.,]\d+)?\s*(?:kb|mb|gb)\b...\)?\.?$`: teks yang pada dasarnya hanya ukuran maksimum, mis. "10MB size limit", "Max 5MB", "(Maximum file size: 2 MB)"
// (awalan max/maksimal opsional, "file size/limit" opsional, angka dengan desimal koma atau titik, satuan KB/MB/GB, akhiran "size limit/max" opsional); (2) `^(?:accepted|supported|allowed)\s+(?:file\s+)?(?:types?|formats?)\b`: "Accepted file types: pdf". Flag `i` = tidak peduli huruf besar/kecil.
// STATUS UAT-034: SELESAI | unit+integrasi LOLOS (tests/extension-file-targets-uat034.test.ts) | E2E LOLOS 2026-12-03 oleh Claude (SmartRecruiters Grab Intern [GIP] - Tech Engineering, terkirim 08:30 UTC, bukti vault 51) | BEKU: jangan ubah
const UPLOAD_RESTRICTION_RE =
  /^\(?\s*(?:(?:max(?:imum)?|maks(?:imal)?)\.?\s*)?(?:file\s+)?(?:size\s+)?(?:limit\s*:?\s*)?\d+(?:[.,]\d+)?\s*(?:kb|mb|gb)\b(?:\s+(?:size\s+)?(?:limit|max(?:imum)?))?\s*\)?\.?$|^(?:accepted|supported|allowed)\s+(?:file\s+)?(?:types?|formats?)\b/i  // pola petunjuk batas unggahan

// isUploadRestrictionText: true bila teks hanya petunjuk batas unggahan, bukan pertanyaan. Parameter: `raw`; spasi dirapatkan lalu dites regex. Dropzone SmartRecruiters menaruhnya di `aria-describedby`; label yang bocor dari sana tidak boleh sampai ke pengguna sebagai kolom wajib.
/**
 * Teks yang hanya petunjuk batas unggahan ("10MB size limit", "Max 5MB", "Accepted file types: pdf"): bukan pertanyaan dan tidak pernah
 * menjadi label kolom. Dropzone SmartRecruiters menaruhnya di `aria-describedby` kontrol berkas; label kontrol yang bocor dari sana
 * tidak boleh sampai ke pengguna sebagai kolom wajib.
 */
export function isUploadRestrictionText(raw: string): boolean {
  return UPLOAD_RESTRICTION_RE.test(String(raw ?? '').replace(/\s+/g, ' ').trim())  // teks tepi dirapikan, lalu dites dengan pola
}
