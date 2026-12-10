/**
 * ============================================================================
 * services/linkedin-import.service.ts  -  Dirigen (orkestrator) impor profil dari PDF
 * ============================================================================
 *
 * PERAN FILE
 *   Menyatukan semua tahap impor profil dari PDF CV/LinkedIn menjadi SATU alur: pemeriksaan PDF -> teks (atau OCR
 *   bila PDF berupa gambar) -> model AI yang mengekstrak JSON -> validasi ketat oleh kode -> pratinjau profil. Bila AI
 *   gagal/habis waktu/hasilnya kosong, dipakai parser aturan (tanpa AI) sebagai cadangan. File ini sendiri hampir
 *   tidak berisi logika parsing; ia hanya MENGATUR URUTAN dan menangani kegagalan, waktu, dan peringatan untuk pengguna.
 *   Alur ini hanya MEMBACA: tidak menulis ke database. Penyimpanan ke profil dilakukan frontend setelah pengguna
 *   menyetujui pratinjau.
 *
 * POSISI DI ALUR APPLIFY
 *   Frontend (kartu impor di halaman Profil: src/components/profile/LinkedInImportCard.tsx) ->
 *   POST /api/profile/import/linkedin-pdf (api/routes/profile-import.ts)
 *     rute memeriksa persetujuan AI, token, bentuk PDF, dan batas laju, lalu memanggil `linkedInImportService.importFromPdf`.
 *   Yang dipanggil file ini:
 *     - services/linkedin-pdf.ts   : validasi + ekstraksi teks PDF + deteksi halaman tipis/teks rusak;
 *     - services/pdf-ocr.ts        : OCR Gemini untuk PDF gambar;
 *     - services/ai-pipeline.service.ts : `aiPipelineService.completeJson` (rantai model AI; jawabannya lewat services/json-output.ts);
 *     - services/linkedin-import.ts: fungsi murni (prompt, parser aturan, normalisasi/validasi, perakitan pratinjau).
 *
 * ANALOGI LARAVEL/MySQL
 *   Seperti sebuah Service class (atau Action) di Laravel yang dipanggil Controller: Controller (rute) hanya mengurus
 *   HTTP, sedangkan Service ini memegang alur bisnis. `deps` (dependency injection lewat konstruktor) setara dengan
 *   meng-inject interface ke Service agar bisa di-mock di tes (tes memberi `llm` palsu, `extractPages` palsu, dst.).
 *
 * DAFTAR ISI
 *   - JsonLlm (type)                  : bentuk fungsi pemanggil model AI.
 *   - AI_BUDGET_MS, IMPORT_TOTAL_BUDGET_MS, MIN_AI_REMAINING_MS, AI_HARD_GRACE_MS, AI_STEP_TIMEOUT_MS : anggaran waktu.
 *   - withTimeout()                   : pagar waktu keras untuk satu panggilan AI (privat).
 *   - LinkedInImportDeps (interface)  : dependensi yang bisa diganti tes.
 *   - OCR_TRUNCATED_WARNING, listPages(), sumDropped : bahan peringatan untuk pengguna.
 *   - class LinkedInImportService     : constructor, importFromPdf() (alur utama), log() (privat).
 *   - linkedInImportService           : satu instance bersama (singleton) yang dipakai rute.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa ada parser aturan kalau sudah ada AI?
 *   J: AI bisa gagal (kuota, jaringan, timeout) atau mengembalikan hasil kosong. Parser aturan memastikan pengguna
 *      tetap mendapat pratinjau (dengan peringatan "periksa dengan teliti") alih-alih galat.
 *   T: Bagaimana mencegah AI mengarang pengalaman kerja?
 *   J: Hasil AI tidak langsung dipakai. normalizeExtraction (linkedin-import.ts) membuang item yang nama perusahaan,
 *      jabatan, sekolah, sertifikat, atau judul penghargaannya tidak muncul di teks PDF (grounding), lalu pengguna
 *      masih meninjau pratinjau sebelum menyimpan.
 *   T: Apa yang terjadi bila seluruh proses terlalu lama?
 *   J: Ada anggaran waktu bertingkat: total 90 detik (parse + OCR + AI), AI paling lama 40 detik (+ 3 detik pagar
 *      keras). Sisa waktu kurang dari 4 detik membuat AI dilewati dan langsung memakai parser aturan.
 *   T: Apakah isi CV tercatat di log?
 *   J: Tidak. `log()` hanya mencatat metode, nama model, durasi, dan hitungan; kegagalan AI hanya dicatat namanya.
 */

// ---- Import: dependensi eksternal dan modul tetangga -------------------------------------------------------
// Modul rantai model AI (OpenRouter/Gemini/dll.). Dipakai hanya untuk `aiPipelineService.completeJson`, yaitu
// pemanggilan model yang jawabannya wajib objek JSON. Di-import sebagai singleton; di tes diganti lewat deps.llm.
import { aiPipelineService } from './ai-pipeline.service.js'
// Tahap 1 (PDF): kelas galat bertipe, pesan-pesan siap tampil, ambang karakter minimum, validasi unggahan,
// ekstraksi teks per halaman, deteksi halaman tipis (untuk OCR sebagian), deteksi teks rusak, dan penghitung huruf+angka.
import { LinkedInImportError, OCR_NOT_CONFIGURED_MESSAGE, OCR_UNAVAILABLE_MESSAGE, PDF_MIN_TEXT_CHARS, PDF_NO_TEXT_MESSAGE, assertPdfUpload, extractPdfPages, findSparsePages, isGarbledPdfText, meaningfulChars } from './linkedin-pdf.js'
// OCR Gemini: seluruh halaman (ocrPdfPages) atau halaman terpilih (ocrPdfSelectedPages). `type OcrOptions` = import
// khusus tipe (hilang saat kompilasi).
import { ocrPdfPages, ocrPdfSelectedPages, type OcrOptions } from './pdf-ocr.js'
// Fungsi-fungsi murni di linkedin-import.ts:
//   assemblePreview      : merakit hasil tervalidasi + metadata + peringatan menjadi objek pratinjau;
//   buildModelPrompt     : menyusun prompt sistem/pengguna untuk model (setelah menyamarkan data kontak);
//   cleanPdfText         : menggabungkan teks halaman dan membersihkannya;
//   emptyMainSections    : mendeteksi bagian Pengalaman/Pendidikan yang ada di teks tetapi menghasilkan nol item;
//   fillAchievementGaps  : melengkapi bidang kosong penghargaan hasil AI dari hasil parser aturan;
//   hasCvSkillsSection   : apakah teks punya seksi Skills/Keahlian yang berisi;
//   isEmptyExtraction    : apakah hasil tervalidasi tidak punya data berguna sama sekali;
//   LIMITS               : tabel batas panjang/jumlah (dipakai untuk memotong daftar skill);
//   mergeDropReasons     : menjumlahkan dua hitungan alasan item terbuang;
//   normalizeExtraction  : validasi + grounding hasil mentah (dari AI atau aturan);
//   parseWithRules       : parser tanpa AI (cadangan).
// `type ImportPreview` dan `type NormalizedExtraction` = tipe bentuk data pratinjau dan hasil tervalidasi.
import {
  assemblePreview,
  buildModelPrompt,
  cleanPdfText,
  emptyMainSections,
  fillAchievementGaps,
  hasCvSkillsSection,
  isEmptyExtraction,
  LIMITS,
  mergeDropReasons,
  normalizeExtraction,
  parseWithRules,
  type ImportPreview,
  type NormalizedExtraction,
} from './linkedin-import.js'

/**
 * Impor profil dari PDF LinkedIn: PDF (di memori) -> teks -> model AI (JSON ketat) atau parser aturan -> pratinjau.
 *
 * - Hanya membaca. Tidak ada tulisan ke database, Storage, atau disk; penyimpanan terjadi di frontend setelah
 *   pengguna mengonfirmasi pratinjau, lewat CRUD profil yang sudah ada.
 * - Model AI dicoba lebih dulu lewat rantai yang sama dengan fitur lain (aiPipelineService.completeJson). Jawabannya
 *   tetap diperiksa kode (normalizeExtraction): fakta yang tidak ada di teks PDF dibuang. Bila model gagal, habis
 *   waktu, atau semua isinya terbuang, parser aturan (parseWithRules) dipakai dan pratinjau diberi peringatan.
 * - Waktu tunggu AI dibatasi satu anggaran total (AI_BUDGET_MS, bawaan 40 detik) yang diteruskan ke rantai sebagai
 *   deadline: rantai berhenti memulai panggilan baru dan memendekkan batas tiap panggilan ke sisa waktu. Pagar
 *   Promise.race (AI_STEP_TIMEOUT_MS) hanya jaga-jaga bila satu panggilan menggantung di luar batas axios.
 * - Kuota draf AI TIDAK terpakai. Batas lajunya ada di AiGuardService.checkImportRate (dipanggil oleh rute).
 * - Isi PDF dan data pribadi tidak dicatat di log; hanya jumlah halaman, karakter, dan item.
 */

// Tipe fungsi pemanggil model AI. Menerima prompt `system` (aturan) dan `user` (isi CV), id pengguna (untuk menentukan
// paket/tier), dan `deadlineAt` (cap waktu absolut dalam ms epoch) dan mengembalikan Promise berisi { text: JSON mentah
// dari model, model: nama model yang berhasil }. Dibuat sebagai tipe supaya tes bisa memberi fungsi palsu.
export type JsonLlm = (params: { system: string; user: string; userId?: string; deadlineAt?: number }) => Promise<{ text: string; model: string | null }>

// Konstanta anggaran waktu (semua dalam milidetik):
//   AI_BUDGET_MS (40 dtk)             : jatah waktu untuk seluruh rantai model AI. Dibaca dari env
//                                       LINKEDIN_IMPORT_AI_BUDGET_MS bila angkanya > 0, jika tidak 40_000.
//                                       Ekspresi `Number(env) > 0 ? Number(env) : 40_000` aman terhadap env kosong/NaN
//                                       karena NaN > 0 bernilai false.
//   IMPORT_TOTAL_BUDGET_MS (90 dtk)   : tenggat total parse + OCR + AI (env LINKEDIN_IMPORT_TOTAL_BUDGET_MS); dipilih
//                                       di bawah batas 120 detik proxy/klien (sesuai komentar asli di bawah).
//   MIN_AI_REMAINING_MS (4 dtk)       : bila sisa waktu total kurang dari ini, AI tidak dicoba sama sekali.
//   AI_HARD_GRACE_MS (3 dtk)          : tambahan pagar keras di atas anggaran AI.
//   AI_STEP_TIMEOUT_MS = anggaran + grace : pagar keras untuk satu panggilan AI bila tidak diatur lain.
// Kalau angka-angka ini diperbesar, pengguna bisa menunggu lebih lama sebelum pratinjau cadangan muncul; kalau
// diperkecil, AI lebih sering dilewati dan hasil lebih sering memakai parser aturan.
/**
 * Anggaran waktu total untuk AI. Rantai penuh (Numes, Gemini, sampai sembilan model OpenRouter, Groq, lalu Claude) bisa
 * memakan beberapa menit; lewat anggaran ini parser aturan dipakai. UAT 2026-11-20: batas lama 75 detik membuat
 * pengguna menunggu 90 sampai 110 detik sebelum pratinjau cadangan muncul. Bisa diubah lewat LINKEDIN_IMPORT_AI_BUDGET_MS.
 */
export const AI_BUDGET_MS = Number(process.env.LINKEDIN_IMPORT_AI_BUDGET_MS) > 0 ? Number(process.env.LINKEDIN_IMPORT_AI_BUDGET_MS) : 40_000
/** Tenggat total terpadu parse + OCR + AI agar tidak melewati batas proxy/klien 120 detik (47.1 P2-7). */
export const IMPORT_TOTAL_BUDGET_MS =
  Number(process.env.LINKEDIN_IMPORT_TOTAL_BUDGET_MS) > 0 ? Number(process.env.LINKEDIN_IMPORT_TOTAL_BUDGET_MS) : 90_000
const MIN_AI_REMAINING_MS = 4_000
/** Pagar keras di atas anggaran, untuk panggilan yang menggantung di luar batas waktu axios (mis. DNS). */
export const AI_HARD_GRACE_MS = 3_000
export const AI_STEP_TIMEOUT_MS = AI_BUDGET_MS + AI_HARD_GRACE_MS

/*
 * withTimeout (privat, generik <T>): pagar waktu keras untuk satu Promise (di sini: panggilan AI).
 * Sama pola dengan withTimeout di linkedin-pdf.ts, bedanya galatnya bernama 'AiTimeout'.
 * Promise.race = "balapan": hasil/galat yang datang lebih dulu antara pekerjaan `p` dan pewaktu `timeout` yang menang.
 * `.finally(...)` membatalkan pewaktu supaya tidak tertinggal. Catatan: ini tidak MEMBATALKAN pekerjaan `p`;
 * ia hanya berhenti menunggunya. Karena itu rantai model sendiri juga diberi `deadlineAt` agar berhenti sendiri.
 * Kalau diubah: tanpa pagar ini, satu panggilan yang menggantung (mis. masalah DNS) bisa membuat request impor
 * menggantung melewati batas waktu proxy.
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('ai_timeout'), { name: 'AiTimeout' })), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

// Dependensi yang bisa disuntik ("dependency injection"). Di produksi `new LinkedInImportService()` tanpa argumen,
// jadi semua bernilai bawaan. Hanya tes yang mengisi, supaya tidak memanggil AI/OCR/jam sungguhan. Keterangan tiap
// bidang sudah ada di komentar masing-masing di bawah; ringkasannya:
//   llm, extractPages, ocrPages, ocrSelectedPages : pengganti panggilan AI / ekstraksi PDF / OCR penuh / OCR sebagian;
//   now, clock                                    : pengganti jam (tanggal sekarang untuk validasi, penghitung durasi);
//   aiTimeoutMs, aiBudgetMs, totalBudgetMs        : pengganti anggaran waktu;
//   log                                           : pengganti penulis log.
export interface LinkedInImportDeps {
  /** Hanya tes yang mengisi ini. Bawaan: aiPipelineService.completeJson (dibaca saat dipanggil). */
  llm?: JsonLlm
  extractPages?: (buffer: Buffer) => Promise<string[]>
  /** OCR untuk PDF tanpa lapisan teks (CV Canva yang diratakan). Bawaan: ocrPdfPages (Gemini). null = tidak tersedia, [] = tanpa teks. */
  ocrPages?: (buffer: Buffer, opts?: OcrOptions) => Promise<string[] | null>
  /** OCR hanya untuk halaman tertentu (PDF hibrida, nomor mulai 1). Bawaan: ocrPdfSelectedPages. null = tidak tersedia; halaman tanpa teks tidak ada di peta. */
  ocrSelectedPages?: (buffer: Buffer, pageNumbers: number[], opts?: OcrOptions) => Promise<Map<number, string> | null>
  now?: () => Date
  /** Pagar keras Promise.race (ms). Bawaan: anggaran + AI_HARD_GRACE_MS. */
  aiTimeoutMs?: number
  /** Anggaran waktu AI (ms) yang diteruskan ke rantai model sebagai deadline. Bawaan: AI_BUDGET_MS. */
  aiBudgetMs?: number
  /** Tenggat waktu total seluruh tahap parse+OCR+AI (ms). Bawaan: IMPORT_TOTAL_BUDGET_MS. */
  totalBudgetMs?: number
  /** Penulis log selesai (satu baris). Bawaan: console.log. Hanya tes yang mengisi ini. */
  log?: (line: string) => void
  /** Jam monotonik untuk durasi (ms). Hanya tes yang mengisi ini. */
  clock?: () => number
}

// Peringatan yang ditampilkan di pratinjau bila Gemini memotong keluaran OCR (finishReason MAX_TOKENS di pdf-ocr.ts).
export const OCR_TRUNCATED_WARNING =
  'Hasil OCR mungkin tidak lengkap karena teks PDF terlalu panjang untuk dibaca sekaligus, jadi bagian akhirnya bisa hilang. Periksa hasilnya dan tambahkan datanya manual bila perlu.'

/*
 * listPages (privat): memformat larik nomor halaman menjadi frasa Indonesia untuk peringatan.
 *   [] atau [2]  -> "" / "2"  (nums.join('') menyambung tanpa pemisah; satu elemen = angkanya saja)
 *   [2, 4]       -> "2 dan 4"
 *   [2, 3, 5]    -> "2, 3, dan 5"  (koma sebelum "dan" hanya bila elemen lebih dari 2, tanda `nums.length > 2 ? ',' : ''`)
 * `slice(0, -1)` = semua elemen kecuali yang terakhir; `nums[nums.length - 1]` = elemen terakhir.
 */
/** "2", "2 dan 4", "2, 3, dan 5": daftar nomor halaman untuk peringatan di pratinjau. */
function listPages(nums: number[]): string {
  if (nums.length <= 1) return nums.join('')
  return `${nums.slice(0, -1).join(', ')}${nums.length > 2 ? ',' : ''} dan ${nums[nums.length - 1]}`
}

// Jumlah SEMUA item yang dibuang validasi (pengalaman + pendidikan + sertifikat + penghargaan + skill).
// Dipakai untuk satu kalimat peringatan "N item tidak dimasukkan ...". Fungsi panah satu baris: parameter `n`
// bertipe NormalizedExtraction, nilai kembali angka.
const sumDropped = (n: NormalizedExtraction) => n.dropped.experiences + n.dropped.education + n.dropped.certifications + n.dropped.achievements + n.dropped.skills

// Kelas layanan. `constructor(private readonly deps: ... = {})` memakai "parameter property" TypeScript: kata
// `private readonly` di parameter otomatis membuat properti `this.deps` (hanya-baca, hanya diakses dari dalam kelas),
// dan `= {}` membuat argumen opsional (tanpa argumen -> semua dependensi bawaan/produksi).
export class LinkedInImportService {
  constructor(private readonly deps: LinkedInImportDeps = {}) {}

  /*
   * importFromPdf: SATU-SATUNYA metode publik; ini seluruh alur impor.
   *
   * Parameter:
   *   body - badan permintaan mentah (seharusnya Buffer PDF). Divalidasi lagi dengan assertPdfUpload (pertahanan
   *          berlapis; rute sudah memeriksanya, tetapi service juga bisa dipanggil dari tempat lain/tes).
   *   ctx  - { userId } untuk memilih paket/tier model AI di rantai (opsional).
   * Nilai kembali: Promise<ImportPreview> = pratinjau { profile, experiences, education, certifications,
   *   achievements, skills, meta, warnings } yang belum disimpan ke mana pun.
   * Galat yang dilempar: LinkedInImportError (kode 400/413/422/503) yang diterjemahkan rute menjadi balasan HTTP.
   * Langkah besar (nomor sama dengan komentar inline di bawah):
   *   A. Siapkan jam dan tenggat total.   B. Ambil teks per halaman; bila PDF gambar/rusak -> OCR penuh.
   *   C. PDF hibrida: OCR hanya halaman tipis.   D. Bersihkan teks, siapkan prompt.
   *   E. Coba AI (dengan anggaran waktu).   F. Bila AI gagal/kosong -> parser aturan.
   *   G. Tambal bagian yang terlewat AI (pendidikan, skill, keterangan penghargaan) dengan parser aturan.
   *   H. Kumpulkan peringatan, rakit pratinjau, catat log ringkas.
   * Efek samping: panggilan keluar ke Gemini (OCR) dan rantai model AI; log satu baris JSON. Tidak menulis DB/disk.
   * Kalau diubah: urutan B -> C -> D penting karena teks akhir (`text`) dipakai sebagai "sumber kebenaran" untuk
   *   grounding; bila teks OCR tidak dimasukkan ke `pages` sebelum cleanPdfText, item dari halaman gambar akan ditolak.
   */
  async importFromPdf(body: unknown, ctx: { userId?: string } = {}): Promise<ImportPreview> {
    // A. Jam: `clock` adalah fungsi pengukur waktu (bawaan Date.now = ms sejak 1970). `??` = pakai nilai kanan bila kiri null/undefined.
    const clock = this.deps.clock ?? Date.now
    const startedAt = clock()
    // Tenggat total absolut = mulai + anggaran total. Dipakai untuk menentukan sisa waktu saat tiba di tahap AI.
    const totalDeadlineAt = startedAt + (this.deps.totalBudgetMs ?? IMPORT_TOTAL_BUDGET_MS)
    const buffer = assertPdfUpload(body)
    let pages: string[]
    let ocrUsed = false
    // Gemini berhenti karena batas keluaran: teks OCR terpotong dan bagian akhirnya hilang (audit 47.1 P1-4).
    let ocrTruncated = false
    // Callback `onTruncated` mengubah flag di atas bila pdf-ocr.ts melaporkan keluaran terpotong (closure: fungsi panah
    // "mengingat" variabel ocrTruncated dari lingkup luar).
    const ocrOpts: OcrOptions = { onTruncated: () => { ocrTruncated = true } }
    // B. Ambil teks. Seluruh blok try/catch: bila ekstraksi biasa melempar 'pdf_no_text' (tak ada teks / teks rusak),
    // tangkap dan coba OCR penuh. Galat lain dilempar ulang apa adanya.
    try {
      // `(a ?? b)(buffer)` : pilih fungsi (versi tes atau extractPdfPages asli) lalu langsung panggil dengan buffer.
      pages = await (this.deps.extractPages ?? extractPdfPages)(buffer)
      // Pemeriksaan ulang teks rusak (extractPdfPages sudah memeriksa; ini menangkap versi tes/injeksi yang tidak).
      if (isGarbledPdfText(pages)) {
        throw new LinkedInImportError(422, 'pdf_no_text', PDF_NO_TEXT_MESSAGE)
      }
    } catch (e) {
      // Hanya LinkedInImportError berkode 'pdf_no_text' yang masuk jalur OCR; selain itu (pdf_unreadable, pdf_too_long,
      // galat tak terduga) dilempar ulang dengan `throw e`.
      if (!(e instanceof LinkedInImportError) || e.code !== 'pdf_no_text') throw e
      // PDF berupa gambar (misalnya CV Canva yang diratakan): baca teksnya dengan OCR.
      const ocr = await (this.deps.ocrPages ?? ocrPdfPages)(buffer, ocrOpts)
      // null: layanan OCR tidak tersedia atau gagal (tanpa kunci, kuota, timeout). Jangan suruh pengguna mengunduh ulang CV-nya.
      if (ocr === null) {
        // Bedakan "kunci OCR memang belum dipasang" (pesan: belum diaktifkan di server) dari "layanan sedang gagal"
        // (pesan: coba lagi nanti). Hanya dicek bila tidak sedang memakai OCR tiruan dari tes.
        const missingKey = !this.deps.ocrPages && !(process.env.GEMINI_API_KEY ?? '').trim()
        throw new LinkedInImportError(503, 'ocr_unavailable', missingKey ? OCR_NOT_CONFIGURED_MESSAGE : OCR_UNAVAILABLE_MESSAGE)
      }
      // OCR berjalan tetapi hasilnya terlalu sedikit (kurang dari 80 karakter bukan-spasi): dianggap tak ada teks.
      if (ocr.join('').replace(/\s+/g, '').length < PDF_MIN_TEXT_CHARS) {
        throw new LinkedInImportError(422, 'pdf_no_text', PDF_NO_TEXT_MESSAGE)
      }
      pages = ocr
      ocrUsed = true
    }
    // C. PDF hibrida: sebagian halaman punya teks, sebagian berupa gambar. OCR hanya untuk halaman yang lapisan teksnya
    // kosong atau terlalu pendek; hasilnya menggantikan halaman itu. Tanpa OCR, teks yang ada dipakai apa adanya.
    // `warnings` = daftar kalimat peringatan yang nanti tampil di pratinjau. `sparsePages` = nomor halaman tipis
    // (dicatat ke log). `ocrPageNumbers` = halaman yang benar-benar diganti hasil OCR.
    const warnings: string[] = []
    let sparsePages: number[] = []
    let ocrPageNumbers: number[] = []
    // Bila sudah OCR penuh di atas, tidak perlu OCR sebagian lagi.
    if (!ocrUsed) {
      sparsePages = findSparsePages(pages)
      if (sparsePages.length > 0) {
        // `Map<nomor halaman, teks>` atau null (OCR tak tersedia).
        let found: Map<number, string> | null
        try {
          found = await (this.deps.ocrSelectedPages ?? ocrPdfSelectedPages)(buffer, sparsePages, ocrOpts)
        } catch {
          // ocrPdfSelectedPages seharusnya tidak melempar; blok ini menjaga bila versi tes/injeksi melempar.
          found = null
        }
        if (found === null) {
          // OCR sebagian gagal: tetap lanjut dengan teks yang ada, hanya beri peringatan (BUKAN galat).
          warnings.push(
            `Halaman ${listPages(sparsePages)} PDF tidak punya teks yang bisa dibaca (kemungkinan berupa gambar) dan OCR sedang tidak tersedia, jadi isinya tidak ikut dibaca. Tambahkan datanya manual, atau coba lagi nanti.`,
          )
        } else {
          // Ganti teks halaman tipis dengan hasil OCR hanya bila OCR menghasilkan LEBIH BANYAK huruf+angka daripada teks asli.
          // `i + 1` mengubah indeks 0-based menjadi nomor halaman 1-based; `found!` = penegasan non-null (sudah dicek di atas).
          pages = pages.map((p, i) => {
            const ocrText = found!.get(i + 1)
            if (ocrText === undefined || meaningfulChars(ocrText) <= meaningfulChars(p)) return p
            ocrPageNumbers.push(i + 1)
            return ocrText
          })
          if (ocrPageNumbers.length > 0) {
            warnings.push(`Halaman ${listPages(ocrPageNumbers)} PDF berupa gambar, jadi teksnya dibaca dengan OCR. Periksa nama, tanggal, email, dan nomor telepon dengan teliti.`)
          }
          // Halaman tipis yang tetap kosong setelah OCR (model tak menemukan teks) dilaporkan terpisah.
          const stillEmpty = sparsePages.filter((n) => !ocrPageNumbers.includes(n))
          if (stillEmpty.length > 0) {
            warnings.push(`Halaman ${listPages(stillEmpty)} PDF tidak punya teks yang bisa dibaca, bahkan setelah OCR. Tambahkan datanya manual bila perlu.`)
          }
        }
      }
    }
    // D. Gabung semua halaman menjadi satu teks bersih. `text` = "sumber kebenaran" untuk grounding AI/aturan.
    const text = cleanPdfText(pages)
    // `now` = tanggal sekarang (dipakai validasi tanggal: mis. menolak tanggal mulai di masa depan). Fungsi panah
    // `(() => new Date())` adalah bawaan bila tes tidak menyuntik jam.
    const now = (this.deps.now ?? (() => new Date()))()
    if (ocrUsed) warnings.push('PDF ini berupa gambar, jadi teksnya dibaca dengan OCR. Periksa nama, tanggal, email, dan nomor telepon dengan teliti.')
    if (ocrTruncated) warnings.push(OCR_TRUNCATED_WARNING)

    // buildModelPrompt memotong teks panjang (batas AI_INPUT_CHARS di linkedin-import.ts) dan menyamarkan email/telepon/NIK.
    const prompt = buildModelPrompt(text)
    if (prompt.truncated) warnings.push('PDF sangat panjang, AI hanya membaca bagian awalnya.')

    // E. Status hasil. `result` tetap null sampai ada hasil tervalidasi yang tidak kosong; `method` menunjukkan sumbernya.
    let result: NormalizedExtraction | null = null
    let method: 'ai' | 'rules' = 'rules'
    let model: string | null = null
    let aiFailed = false
    let aiError: string | null = null
    const aiStartedAt = clock()

    try {
      // Pilih pemanggil AI: versi tes, atau rantai produksi. `(p) => aiPipelineService.completeJson(p)` dibungkus fungsi
      // panah supaya `completeJson` dibaca saat dipanggil (bukan saat modul dimuat) dan `this`-nya tetap benar.
      const llm: JsonLlm = this.deps.llm ?? ((p) => aiPipelineService.completeJson(p))
      const budgetMs = this.deps.aiBudgetMs ?? AI_BUDGET_MS
      // Sisa waktu total setelah parse/OCR. Bila kurang dari 4 detik, jangan mulai AI (hampir pasti tak sempat).
      const remainingTotalMs = totalDeadlineAt - clock()
      if (remainingTotalMs < MIN_AI_REMAINING_MS) {
        aiFailed = true
        aiError = 'TotalBudgetExhausted'
      } else {
        // Jatah AI = yang lebih kecil antara anggaran AI dan sisa waktu total.
        const effectiveBudgetMs = Math.min(budgetMs, remainingTotalMs)
        // Dua pagar waktu: (1) `deadlineAt` diteruskan ke rantai model supaya ia berhenti sendiri; (2) withTimeout sebagai
        // pagar keras tambahan (jatah + 3 detik, atau aiTimeoutMs dari tes yang dibatasi sisa waktu + 3 detik).
        const out = await withTimeout(
          llm({ system: prompt.system, user: prompt.user, userId: ctx.userId, deadlineAt: Date.now() + effectiveBudgetMs }),
          this.deps.aiTimeoutMs !== undefined ? Math.min(this.deps.aiTimeoutMs, remainingTotalMs + AI_HARD_GRACE_MS) : effectiveBudgetMs + AI_HARD_GRACE_MS,
        )
        // JSON.parse mengubah teks JSON model menjadi objek (aman: acceptJsonObject sudah memastikan ia JSON objek valid).
        // normalizeExtraction memvalidasi dan "meng-ground" hasil terhadap `text`; item yang mengarang dibuang.
        const normalized = normalizeExtraction(JSON.parse(out.text), { sourceText: text, now })
        // Hasil AI yang setelah validasi kosong total dianggap gagal -> lanjut ke parser aturan di bawah.
        if (!isEmptyExtraction(normalized)) {
          result = normalized
          method = 'ai'
          model = out.model ?? null
        }
      }
    } catch (e) {
      // Setiap kegagalan AI (timeout, rantai habis, JSON rusak, dst.) tidak menggagalkan impor; cukup catat dan lanjut.
      aiFailed = true
      // Pesan galat bisa memuat potongan isi permintaan; hanya nama galatnya yang dicatat.
      aiError = (e as Error)?.name ?? 'Error'
      console.warn(`[linkedin-import] AI gagal (${aiError}), memakai parser aturan`)
    }
    const aiMs = clock() - aiStartedAt

    // F. Cadangan: parser aturan (tanpa AI). Hasilnya TETAP divalidasi oleh normalizeExtraction yang sama.
    if (!result) {
      const normalized = normalizeExtraction(parseWithRules(text), { sourceText: text, now })
      if (!isEmptyExtraction(normalized)) {
        result = normalized
        // Pesan peringatan berbeda: AI gagal (error/timeout) vs AI jalan tetapi tak menemukan data.
        warnings.push(
          aiFailed
            ? 'AI sedang tidak tersedia, jadi PDF dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.'
            : 'AI tidak menemukan data yang bisa dipakai, jadi PDF dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.',
        )
      }
    }
    // Baik AI maupun aturan tidak menemukan apa pun: catat log kegagalan dan lempar 422 'nothing_found' (tanpa isi PDF di log).
    if (!result) {
      this.log({ event: 'import_failed', code: 'nothing_found', method: null, model: null, aiFailed, aiError, pages: pages.length, chars: text.length, durationMs: clock() - startedAt, aiMs })
      const nothingMsg = ocrUsed
        ? 'Tidak ada data profil yang bisa dibaca dari PDF ini meskipun sudah dipindai dengan OCR. Pastikan berkas memuat isi CV yang jelas atau isi profil secara manual.'
        : 'Tidak ada data profil yang bisa dibaca dari PDF ini. Pastikan berkas berupa CV PDF berteks standar atau ekspor LinkedIn (Lainnya, Simpan ke PDF).'
      throw new LinkedInImportError(422, 'nothing_found', nothingMsg)
    }

    // G. Tambal hasil AI dengan parser aturan untuk bagian yang sering terlewat. Ketiga tambalan hanya berlaku bila
    // method === 'ai' (kalau sudah murni parser aturan tidak ada gunanya dibaca ulang) dan hanya mengisi yang KOSONG.
    // AI sering melewatkan Pendidikan pada CV biasa (bukan ekspor LinkedIn). Bila seksinya ada di PDF tetapi AI
    // tidak menghasilkan satu entri pun, bagian itu dibaca ulang dengan parser aturan. Hasil AI lain tidak disentuh.
    // `emptyMainSections(text, { experience: 1, education: 0 })` dipakai sebagai "apakah seksi Pendidikan ada isinya di teks?"
    // (experience diset 1 agar seksi Pengalaman tidak ikut dilaporkan; hanya 'Pendidikan' yang dicari di hasilnya).
    if (method === 'ai' && result.education.length === 0 && emptyMainSections(text, { experience: 1, education: 0 }).includes('Pendidikan')) {
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now })
      if (fromRules.education.length > 0) {
        // Spread `...result` menyalin semua bidang hasil AI, lalu bidang berikutnya menimpa yang diganti saja
        // (pola "salin objek lalu ubah sebagian", tanpa mengubah objek aslinya).
        result = {
          ...result,
          education: fromRules.education,
          dropped: { ...result.dropped, education: result.dropped.education + fromRules.dropped.education },
          // Alasan pendidikan dihitung dari pembacaan ulang; alasan pengalaman tetap milik hasil AI.
          dropReasons: { ...result.dropReasons, education: mergeDropReasons(result.dropReasons, fromRules.dropReasons).education },
        }
        warnings.push('AI tidak menemukan riwayat pendidikan, jadi bagian Pendidikan dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.')
      }
    }

    // Hal yang sama untuk skill: CV biasa punya seksi Skills/Keahlian, tetapi AI kadang hanya mengisi pengalaman.
    // Syarat: tidak ada skill kategori 'technical' dari AI (`some` = ada minimal satu yang memenuhi; di-negasi `!`)
    // DAN teks memang punya seksi skill berisi.
    if (method === 'ai' && !result.skills.some((k) => k.category === 'technical') && hasCvSkillsSection(text)) {
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now }).skills.filter((k) => k.category === 'technical')
      if (fromRules.length > 0) {
        // Skill non-teknis hasil AI (mis. bahasa) dipertahankan; skill teknis dari aturan ditaruh di depan; dipotong ke batas 50.
        const languages = result.skills.filter((k) => k.category !== 'technical')
        result = { ...result, skills: [...fromRules, ...languages].slice(0, LIMITS.maxSkills) }
        warnings.push('AI tidak menemukan skill, jadi bagian Skill dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.')
      }
    }

    // AI sering menjawab null untuk keterangan di bawah judul penghargaan atau publikasi. Bidang yang kosong dilengkapi dari
    // parser aturan untuk judul yang sama; yang sudah diisi AI tidak disentuh.
    // Hanya dijalankan bila ada penghargaan hasil AI dengan paling sedikit satu bidang kosong (`||` berantai = salah satu kosong).
    if (method === 'ai' && result.achievements.some((a) => !a.description || !a.url || !a.issuer || !a.achievement_date)) {
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now }).achievements
      // gaps = { items: daftar penghargaan sesudah dilengkapi, filled: jumlah item yang diisi }. Judul tidak berubah.
      const gaps = fillAchievementGaps(result.achievements, fromRules)
      if (gaps.filled > 0) result = { ...result, achievements: gaps.items }
    }

    // H. Peringatan penutup dan perakitan hasil.
    // Bagian yang ada di PDF tetapi tidak menghasilkan satu item pun: beri tahu, supaya kosongnya tidak dikira data kosong.
    const missing = emptyMainSections(text, { experience: result.experiences.length, education: result.education.length })
    if (missing.length > 0) {
      warnings.push(`Bagian ${missing.join(' dan ')} ada di PDF tetapi isinya tidak berhasil dibaca. Tambahkan manual bila perlu.`)
    }

    // Total item yang dibuang validasi (tidak lengkap / tidak ada di teks PDF) dilaporkan sebagai satu kalimat.
    const dropped = sumDropped(result)
    if (dropped > 0) warnings.push(`${dropped} item tidak dimasukkan karena datanya tidak lengkap atau tidak cocok dengan isi PDF. Tambahkan manual bila perlu.`)

    // Perakitan akhir: hasil tervalidasi + metadata (metode, model, jumlah halaman, apakah teks terpotong) + peringatan.
    const preview = assemblePreview(result, text, { method, model, pages: pages.length, truncated: prompt.truncated }, warnings)
    // Satu baris log ringkas untuk diagnosis. Hanya angka dan kode (jumlah halaman/karakter, hitungan per jenis,
    // alasan item dibuang). TIDAK ada isi PDF atau data pribadi.
    this.log({
      event: 'import_done',
      method,
      model,
      aiFailed,
      aiError,
      durationMs: clock() - startedAt,
      aiMs,
      pages: pages.length,
      chars: text.length,
      // Nomor halaman saja (tanpa isi): halaman tanpa lapisan teks dan halaman yang berhasil dibaca dengan OCR.
      sparsePages,
      ocrPages: ocrPageNumbers,
      counts: {
        experiences: preview.experiences.length,
        education: preview.education.length,
        certifications: preview.certifications.length,
        awards: preview.achievements.filter((a) => a.category === 'award').length,
        publications: preview.achievements.filter((a) => a.category === 'publication').length,
        skills: preview.skills.filter((k) => k.category !== 'language').length,
        languages: preview.skills.filter((k) => k.category === 'language').length,
      },
      dropped: preview.meta.dropped,
      // Hitungan per kode alasan item terbuang (tanpa isi PDF), untuk mendiagnosis impor yang kehilangan item.
      dropReasons: result.dropReasons,
      emptySections: missing,
    })
    return preview
  }

  /**
   * Satu baris JSON dengan awalan tetap, supaya mudah dicari (grep '[linkedin-import] {') dan dicatat di log uji.
   * Hanya metode, nama model, durasi, dan hitungan; tidak ada isi PDF atau data pribadi.
   */
  // `private` = hanya bisa dipanggil dari dalam kelas ini. `Record<string, unknown>` = objek bebas berkunci teks.
  // Mengubah objek menjadi satu baris `[linkedin-import] {json}` lalu menulisnya lewat deps.log (tes) atau console.log
  // (produksi; di Railway tampil di log layanan). Awalan tetap memudahkan pencarian dengan grep.
  private log(entry: Record<string, unknown>): void {
    const line = `[linkedin-import] ${JSON.stringify(entry)}`
    if (this.deps.log) this.deps.log(line)
    else console.log(line)
  }
}

// Instance tunggal (singleton) tanpa dependensi khusus = konfigurasi produksi. Diimpor oleh api/routes/profile-import.ts
// sebagai nilai bawaan `importer` (tes rute menggantinya lewat opsi plugin). Mirip binding singleton di service container Laravel.
export const linkedInImportService = new LinkedInImportService()
