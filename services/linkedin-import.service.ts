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
  assemblePreview,  // Merakit hasil menjadi objek pratinjau
  buildModelPrompt,  // Menyusun prompt sistem dan pengguna untuk model
  cleanPdfText,  // Menggabung dan membersihkan teks halaman
  emptyMainSections,  // Mendeteksi bagian utama (Pengalaman/Pendidikan) yang kosong
  fillAchievementGaps,  // Melengkapi bidang kosong penghargaan dari parser aturan
  hasCvSkillsSection,  // Apakah teks punya seksi Skills berisi
  isEmptyExtraction,  // Apakah hasil validasi kosong total
  LIMITS,  // Tabel batas panjang dan jumlah
  mergeDropReasons,  // Menjumlahkan alasan item terbuang
  normalizeExtraction,  // Validasi dan grounding hasil mentah
  parseWithRules,  // Parser aturan (tanpa AI)
  type ImportPreview,  // Tipe pratinjau (hilang saat kompilasi)
  type NormalizedExtraction,  // Tipe hasil tervalidasi (hilang saat kompilasi)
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
  Number(process.env.LINKEDIN_IMPORT_TOTAL_BUDGET_MS) > 0 ? Number(process.env.LINKEDIN_IMPORT_TOTAL_BUDGET_MS) : 90_000  // Pakai env bila angkanya lebih dari 0, kalau tidak 90 detik
const MIN_AI_REMAINING_MS = 4_000  // Sisa waktu total di bawah 4 detik: AI tidak dicoba sama sekali
/** Pagar keras di atas anggaran, untuk panggilan yang menggantung di luar batas waktu axios (mis. DNS). */
export const AI_HARD_GRACE_MS = 3_000
export const AI_STEP_TIMEOUT_MS = AI_BUDGET_MS + AI_HARD_GRACE_MS  // Pagar keras satu langkah AI = anggaran AI + 3 detik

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
  // Penampung id timer supaya bisa dibatalkan dengan clearTimeout.
  let timer: ReturnType<typeof setTimeout>
  // Promise yang menolak dengan galat 'ai_timeout' (nama AiTimeout) bila waktu habis.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('ai_timeout'), { name: 'AiTimeout' })), ms)  // setTimeout menolak promise setelah ms milidetik
  })
  // Promise.race mengambil yang selesai lebih dulu (hasil asli atau timeout); finally membersihkan timer agar tidak bocor.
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
  extractPages?: (buffer: Buffer) => Promise<string[]>  // Ekstraksi teks per halaman PDF (tiruan di tes)
  /** OCR untuk PDF tanpa lapisan teks (CV Canva yang diratakan). Bawaan: ocrPdfPages (Gemini). null = tidak tersedia, [] = tanpa teks. */
  ocrPages?: (buffer: Buffer, opts?: OcrOptions) => Promise<string[] | null>
  /** OCR hanya untuk halaman tertentu (PDF hibrida, nomor mulai 1). Bawaan: ocrPdfSelectedPages. null = tidak tersedia; halaman tanpa teks tidak ada di peta. */
  ocrSelectedPages?: (buffer: Buffer, pageNumbers: number[], opts?: OcrOptions) => Promise<Map<number, string> | null>
  now?: () => Date  // Pengganti tanggal sekarang (tes)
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
  'Hasil OCR mungkin tidak lengkap karena teks PDF terlalu panjang untuk dibaca sekaligus, jadi bagian akhirnya bisa hilang. Periksa hasilnya dan tambahkan datanya manual bila perlu.'  // Teks peringatan siap tampil di pratinjau

/*
 * listPages (privat): memformat larik nomor halaman menjadi frasa Indonesia untuk peringatan.
 *   [] atau [2]  -> "" / "2"  (nums.join('') menyambung tanpa pemisah; satu elemen = angkanya saja)
 *   [2, 4]       -> "2 dan 4"
 *   [2, 3, 5]    -> "2, 3, dan 5"  (koma sebelum "dan" hanya bila elemen lebih dari 2, tanda `nums.length > 2 ? ',' : ''`)
 * `slice(0, -1)` = semua elemen kecuali yang terakhir; `nums[nums.length - 1]` = elemen terakhir.
 */
/** "2", "2 dan 4", "2, 3, dan 5": daftar nomor halaman untuk peringatan di pratinjau. */
function listPages(nums: number[]): string {
  // Kurang dari dua nomor: tampilkan apa adanya.
  if (nums.length <= 1) return nums.join('')
  // Beberapa nomor: pisah dengan koma, tambah koma terakhir bila lebih dari dua, lalu "dan" sebelum nomor terakhir.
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
    // Catat waktu mulai (untuk menghitung durasi).
    const startedAt = clock()
    // Tenggat total absolut = mulai + anggaran total. Dipakai untuk menentukan sisa waktu saat tiba di tahap AI.
    const totalDeadlineAt = startedAt + (this.deps.totalBudgetMs ?? IMPORT_TOTAL_BUDGET_MS)
    // Validasi unggahan: wajib berkas PDF (assertPdfUpload di linkedin-pdf.ts); hasilnya Buffer byte PDF.
    const buffer = assertPdfUpload(body)
    // Teks per halaman.
    let pages: string[]
    // Penanda: apakah OCR penuh dipakai.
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
        // Teks rusak sesudah ekstraksi diperlakukan sama seperti PDF tanpa teks.
        throw new LinkedInImportError(422, 'pdf_no_text', PDF_NO_TEXT_MESSAGE)
      }
    // Galat ekstraksi tertangkap di sini.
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
        // Lempar 503: kunci OCR belum dipasang atau layanan sedang gangguan (pesan berbeda).
        throw new LinkedInImportError(503, 'ocr_unavailable', missingKey ? OCR_NOT_CONFIGURED_MESSAGE : OCR_UNAVAILABLE_MESSAGE)
      }
      // OCR berjalan tetapi hasilnya terlalu sedikit (kurang dari 80 karakter bukan-spasi): dianggap tak ada teks.
      if (ocr.join('').replace(/\s+/g, '').length < PDF_MIN_TEXT_CHARS) {
        // Lempar 422 'pdf_no_text'.
        throw new LinkedInImportError(422, 'pdf_no_text', PDF_NO_TEXT_MESSAGE)
      }
      // Pakai teks hasil OCR sebagai isi halaman.
      pages = ocr
      // Tandai OCR dipakai (dipakai untuk peringatan di pratinjau).
      ocrUsed = true
    }
    // C. PDF hibrida: sebagian halaman punya teks, sebagian berupa gambar. OCR hanya untuk halaman yang lapisan teksnya
    // kosong atau terlalu pendek; hasilnya menggantikan halaman itu. Tanpa OCR, teks yang ada dipakai apa adanya.
    // `warnings` = daftar kalimat peringatan yang nanti tampil di pratinjau. `sparsePages` = nomor halaman tipis
    // (dicatat ke log). `ocrPageNumbers` = halaman yang benar-benar diganti hasil OCR.
    const warnings: string[] = []
    // Nomor halaman yang tipis.
    let sparsePages: number[] = []
    // Nomor halaman yang diganti hasil OCR.
    let ocrPageNumbers: number[] = []
    // Bila sudah OCR penuh di atas, tidak perlu OCR sebagian lagi.
    if (!ocrUsed) {
      // Cari halaman tanpa teks atau terlalu pendek (findSparsePages di linkedin-pdf.ts).
      sparsePages = findSparsePages(pages)
      // Ada halaman tipis: coba OCR hanya halaman itu.
      if (sparsePages.length > 0) {
        // `Map<nomor halaman, teks>` atau null (OCR tak tersedia).
        let found: Map<number, string> | null
        // try: OCR sebagian.
        try {
          // Panggil OCR halaman terpilih (versi tes, atau ocrPdfSelectedPages di pdf-ocr.ts).
          found = await (this.deps.ocrSelectedPages ?? ocrPdfSelectedPages)(buffer, sparsePages, ocrOpts)
        // catch: galat tak terduga dari OCR.
        } catch {
          // ocrPdfSelectedPages seharusnya tidak melempar; blok ini menjaga bila versi tes/injeksi melempar.
          found = null
        }
        // OCR sebagian tidak tersedia (null).
        if (found === null) {
          // OCR sebagian gagal: tetap lanjut dengan teks yang ada, hanya beri peringatan (BUKAN galat).
          warnings.push(
            `Halaman ${listPages(sparsePages)} PDF tidak punya teks yang bisa dibaca (kemungkinan berupa gambar) dan OCR sedang tidak tersedia, jadi isinya tidak ikut dibaca. Tambahkan datanya manual, atau coba lagi nanti.`,  // Isi peringatan ke pengguna
          )
        // OCR berhasil: ganti halaman tipis dengan hasilnya.
        } else {
          // Ganti teks halaman tipis dengan hasil OCR hanya bila OCR menghasilkan LEBIH BANYAK huruf+angka daripada teks asli.
          // `i + 1` mengubah indeks 0-based menjadi nomor halaman 1-based; `found!` = penegasan non-null (sudah dicek di atas).
          pages = pages.map((p, i) => {
            // Teks OCR halaman ke-(i+1), bila ada.
            const ocrText = found!.get(i + 1)
            // Lewati bila OCR kosong atau tidak lebih banyak huruf dan angka daripada teks asli.
            if (ocrText === undefined || meaningfulChars(ocrText) <= meaningfulChars(p)) return p
            // Catat nomor halaman yang diganti.
            ocrPageNumbers.push(i + 1)
            // Pakai teks OCR untuk halaman ini.
            return ocrText
          })
          // Beri peringatan hanya bila ada halaman yang diganti.
          if (ocrPageNumbers.length > 0) {
            warnings.push(`Halaman ${listPages(ocrPageNumbers)} PDF berupa gambar, jadi teksnya dibaca dengan OCR. Periksa nama, tanggal, email, dan nomor telepon dengan teliti.`)  // Peringatan: periksa nama, tanggal, email, telepon
          }
          // Halaman tipis yang tetap kosong setelah OCR (model tak menemukan teks) dilaporkan terpisah.
          const stillEmpty = sparsePages.filter((n) => !ocrPageNumbers.includes(n))
          // Halaman tipis yang tetap kosong dilaporkan terpisah.
          if (stillEmpty.length > 0) {
            warnings.push(`Halaman ${listPages(stillEmpty)} PDF tidak punya teks yang bisa dibaca, bahkan setelah OCR. Tambahkan datanya manual bila perlu.`)  // Peringatan: halaman tetap tanpa teks
          }
        }
      }
    }
    // D. Gabung semua halaman menjadi satu teks bersih. `text` = "sumber kebenaran" untuk grounding AI/aturan.
    const text = cleanPdfText(pages)
    // `now` = tanggal sekarang (dipakai validasi tanggal: mis. menolak tanggal mulai di masa depan). Fungsi panah
    // `(() => new Date())` adalah bawaan bila tes tidak menyuntik jam.
    const now = (this.deps.now ?? (() => new Date()))()
    // PDF dibaca OCR: beri peringatan agar pengguna memeriksa data penting.
    if (ocrUsed) warnings.push('PDF ini berupa gambar, jadi teksnya dibaca dengan OCR. Periksa nama, tanggal, email, dan nomor telepon dengan teliti.')
    // Keluaran OCR terpotong: beri peringatan.
    if (ocrTruncated) warnings.push(OCR_TRUNCATED_WARNING)

    // buildModelPrompt memotong teks panjang (batas AI_INPUT_CHARS di linkedin-import.ts) dan menyamarkan email/telepon/NIK.
    const prompt = buildModelPrompt(text)
    // Teks terlalu panjang sehingga dipotong: beri tahu pengguna.
    if (prompt.truncated) warnings.push('PDF sangat panjang, AI hanya membaca bagian awalnya.')

    // E. Status hasil. `result` tetap null sampai ada hasil tervalidasi yang tidak kosong; `method` menunjukkan sumbernya.
    let result: NormalizedExtraction | null = null
    // Metode hasil: 'ai' atau 'rules' (bawaan 'rules').
    let method: 'ai' | 'rules' = 'rules'
    // Nama model yang berhasil menjawab.
    let model: string | null = null
    // Penanda AI gagal.
    let aiFailed = false
    // Nama galat AI (tanpa isi pesan).
    let aiError: string | null = null
    // Catat waktu mulai langkah AI.
    const aiStartedAt = clock()

    // try membungkus langkah AI; galat apa pun ditangani di catch.
    try {
      // Pilih pemanggil AI: versi tes, atau rantai produksi. `(p) => aiPipelineService.completeJson(p)` dibungkus fungsi
      // panah supaya `completeJson` dibaca saat dipanggil (bukan saat modul dimuat) dan `this`-nya tetap benar.
      const llm: JsonLlm = this.deps.llm ?? ((p) => aiPipelineService.completeJson(p))
      // Anggaran waktu AI (ms).
      const budgetMs = this.deps.aiBudgetMs ?? AI_BUDGET_MS
      // Sisa waktu total setelah parse/OCR. Bila kurang dari 4 detik, jangan mulai AI (hampir pasti tak sempat).
      const remainingTotalMs = totalDeadlineAt - clock()
      // Waktu total hampir habis: lewati AI.
      if (remainingTotalMs < MIN_AI_REMAINING_MS) {
        // Tandai AI gagal.
        aiFailed = true
        // Alasan: tenggat total terpakai.
        aiError = 'TotalBudgetExhausted'
      // Masih ada waktu: panggil AI.
      } else {
        // Jatah AI = yang lebih kecil antara anggaran AI dan sisa waktu total.
        const effectiveBudgetMs = Math.min(budgetMs, remainingTotalMs)
        // Dua pagar waktu: (1) `deadlineAt` diteruskan ke rantai model supaya ia berhenti sendiri; (2) withTimeout sebagai
        // pagar keras tambahan (jatah + 3 detik, atau aiTimeoutMs dari tes yang dibatasi sisa waktu + 3 detik).
        const out = await withTimeout(
          llm({ system: prompt.system, user: prompt.user, userId: ctx.userId, deadlineAt: Date.now() + effectiveBudgetMs }),  // Panggil model: prompt sistem dan pengguna, id pengguna (untuk kuota dan BYOK), tenggat absolut
          this.deps.aiTimeoutMs !== undefined ? Math.min(this.deps.aiTimeoutMs, remainingTotalMs + AI_HARD_GRACE_MS) : effectiveBudgetMs + AI_HARD_GRACE_MS,  // Pagar keras Promise.race: dari tes (dibatasi sisa waktu) atau jatah AI + 3 detik
        )
        // JSON.parse mengubah teks JSON model menjadi objek (aman: acceptJsonObject sudah memastikan ia JSON objek valid).
        // normalizeExtraction memvalidasi dan "meng-ground" hasil terhadap `text`; item yang mengarang dibuang.
        const normalized = normalizeExtraction(JSON.parse(out.text), { sourceText: text, now })
        // Hasil AI yang setelah validasi kosong total dianggap gagal -> lanjut ke parser aturan di bawah.
        if (!isEmptyExtraction(normalized)) {
          // Hasil AI valid dan tidak kosong: pakai.
          result = normalized
          // Tandai metode AI.
          method = 'ai'
          // Catat nama model yang menjawab.
          model = out.model ?? null
        }
      }
    // Semua kegagalan AI (timeout, JSON rusak, rantai habis) berakhir di sini.
    } catch (e) {
      // Setiap kegagalan AI (timeout, rantai habis, JSON rusak, dst.) tidak menggagalkan impor; cukup catat dan lanjut.
      aiFailed = true
      // Pesan galat bisa memuat potongan isi permintaan; hanya nama galatnya yang dicatat.
      aiError = (e as Error)?.name ?? 'Error'
      // Catat peringatan (hanya nama galat), lalu lanjut ke parser aturan.
      console.warn(`[linkedin-import] AI gagal (${aiError}), memakai parser aturan`)
    }
    // Lama langkah AI (ms), untuk log.
    const aiMs = clock() - aiStartedAt

    // F. Cadangan: parser aturan (tanpa AI). Hasilnya TETAP divalidasi oleh normalizeExtraction yang sama.
    if (!result) {
      // Jalankan parser aturan lalu validasi dengan normalizeExtraction yang sama seperti hasil AI.
      const normalized = normalizeExtraction(parseWithRules(text), { sourceText: text, now })
      // Pakai hanya bila ada isinya.
      if (!isEmptyExtraction(normalized)) {
        // Hasil parser aturan dipakai.
        result = normalized
        // Pesan peringatan berbeda: AI gagal (error/timeout) vs AI jalan tetapi tak menemukan data.
        warnings.push(
          aiFailed  // Pesan bila AI gagal
            ? 'AI sedang tidak tersedia, jadi PDF dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.'  // AI gagal (galat atau timeout)
            : 'AI tidak menemukan data yang bisa dipakai, jadi PDF dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.',  // AI jalan tetapi tidak menemukan data
        )
      }
    }
    // Baik AI maupun aturan tidak menemukan apa pun: catat log kegagalan dan lempar 422 'nothing_found' (tanpa isi PDF di log).
    if (!result) {
      // Catat log kegagalan (angka dan kode saja).
      this.log({ event: 'import_failed', code: 'nothing_found', method: null, model: null, aiFailed, aiError, pages: pages.length, chars: text.length, durationMs: clock() - startedAt, aiMs })
      // Pilih pesan galat: dengan atau tanpa OCR.
      const nothingMsg = ocrUsed
        ? 'Tidak ada data profil yang bisa dibaca dari PDF ini meskipun sudah dipindai dengan OCR. Pastikan berkas memuat isi CV yang jelas atau isi profil secara manual.'  // Pesan bila OCR sudah dipakai
        : 'Tidak ada data profil yang bisa dibaca dari PDF ini. Pastikan berkas berupa CV PDF berteks standar atau ekspor LinkedIn (Lainnya, Simpan ke PDF).'  // Pesan bila tidak memakai OCR
      // Lempar 422 'nothing_found'.
      throw new LinkedInImportError(422, 'nothing_found', nothingMsg)
    }

    // G. Tambal hasil AI dengan parser aturan untuk bagian yang sering terlewat. Ketiga tambalan hanya berlaku bila
    // method === 'ai' (kalau sudah murni parser aturan tidak ada gunanya dibaca ulang) dan hanya mengisi yang KOSONG.
    // AI sering melewatkan Pendidikan pada CV biasa (bukan ekspor LinkedIn). Bila seksinya ada di PDF tetapi AI
    // tidak menghasilkan satu entri pun, bagian itu dibaca ulang dengan parser aturan. Hasil AI lain tidak disentuh.
    // `emptyMainSections(text, { experience: 1, education: 0 })` dipakai sebagai "apakah seksi Pendidikan ada isinya di teks?"
    // (experience diset 1 agar seksi Pengalaman tidak ikut dilaporkan; hanya 'Pendidikan' yang dicari di hasilnya).
    if (method === 'ai' && result.education.length === 0 && emptyMainSections(text, { experience: 1, education: 0 }).includes('Pendidikan')) {
      // Jalankan parser aturan untuk membaca ulang pendidikan.
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now })
      // Hanya dipakai bila parser menemukan pendidikan.
      if (fromRules.education.length > 0) {
        // Spread `...result` menyalin semua bidang hasil AI, lalu bidang berikutnya menimpa yang diganti saja
        // (pola "salin objek lalu ubah sebagian", tanpa mengubah objek aslinya).
        result = {
          // Salin semua bidang hasil AI.
          ...result,
          // Ganti pendidikan dengan hasil parser aturan.
          education: fromRules.education,
          // Jumlah item terbuang untuk pendidikan digabung.
          dropped: { ...result.dropped, education: result.dropped.education + fromRules.dropped.education },
          // Alasan pendidikan dihitung dari pembacaan ulang; alasan pengalaman tetap milik hasil AI.
          dropReasons: { ...result.dropReasons, education: mergeDropReasons(result.dropReasons, fromRules.dropReasons).education },
        }
        // Beri tahu pengguna bagian ini dibaca dengan aturan sederhana.
        warnings.push('AI tidak menemukan riwayat pendidikan, jadi bagian Pendidikan dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.')
      }
    }

    // Hal yang sama untuk skill: CV biasa punya seksi Skills/Keahlian, tetapi AI kadang hanya mengisi pengalaman.
    // Syarat: tidak ada skill kategori 'technical' dari AI (`some` = ada minimal satu yang memenuhi; di-negasi `!`)
    // DAN teks memang punya seksi skill berisi.
    if (method === 'ai' && !result.skills.some((k) => k.category === 'technical') && hasCvSkillsSection(text)) {
      // Skill teknis hasil parser aturan.
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now }).skills.filter((k) => k.category === 'technical')
      // Hanya bila ada.
      if (fromRules.length > 0) {
        // Skill non-teknis hasil AI (mis. bahasa) dipertahankan; skill teknis dari aturan ditaruh di depan; dipotong ke batas 50.
        const languages = result.skills.filter((k) => k.category !== 'technical')
        // Skill teknis dari aturan di depan, lalu skill non-teknis dari AI, dipotong ke batas LIMITS.maxSkills.
        result = { ...result, skills: [...fromRules, ...languages].slice(0, LIMITS.maxSkills) }
        // Beri peringatan.
        warnings.push('AI tidak menemukan skill, jadi bagian Skill dibaca dengan aturan sederhana. Periksa hasilnya dengan teliti.')
      }
    }

    // AI sering menjawab null untuk keterangan di bawah judul penghargaan atau publikasi. Bidang yang kosong dilengkapi dari
    // parser aturan untuk judul yang sama; yang sudah diisi AI tidak disentuh.
    // Hanya dijalankan bila ada penghargaan hasil AI dengan paling sedikit satu bidang kosong (`||` berantai = salah satu kosong).
    if (method === 'ai' && result.achievements.some((a) => !a.description || !a.url || !a.issuer || !a.achievement_date)) {
      // Penghargaan hasil parser aturan sebagai bahan pelengkap.
      const fromRules = normalizeExtraction(parseWithRules(text), { sourceText: text, now }).achievements
      // gaps = { items: daftar penghargaan sesudah dilengkapi, filled: jumlah item yang diisi }. Judul tidak berubah.
      const gaps = fillAchievementGaps(result.achievements, fromRules)
      // Ganti daftar penghargaan hanya bila ada bidang yang terisi.
      if (gaps.filled > 0) result = { ...result, achievements: gaps.items }
    }

    // H. Peringatan penutup dan perakitan hasil.
    // Bagian yang ada di PDF tetapi tidak menghasilkan satu item pun: beri tahu, supaya kosongnya tidak dikira data kosong.
    const missing = emptyMainSections(text, { experience: result.experiences.length, education: result.education.length })
    // Ada bagian yang kosong: beri peringatan.
    if (missing.length > 0) {
      warnings.push(`Bagian ${missing.join(' dan ')} ada di PDF tetapi isinya tidak berhasil dibaca. Tambahkan manual bila perlu.`)  // Peringatan bagian yang tak terbaca
    }

    // Total item yang dibuang validasi (tidak lengkap / tidak ada di teks PDF) dilaporkan sebagai satu kalimat.
    const dropped = sumDropped(result)
    // Beri peringatan jumlah item yang dibuang validasi.
    if (dropped > 0) warnings.push(`${dropped} item tidak dimasukkan karena datanya tidak lengkap atau tidak cocok dengan isi PDF. Tambahkan manual bila perlu.`)

    // Perakitan akhir: hasil tervalidasi + metadata (metode, model, jumlah halaman, apakah teks terpotong) + peringatan.
    const preview = assemblePreview(result, text, { method, model, pages: pages.length, truncated: prompt.truncated }, warnings)
    // Satu baris log ringkas untuk diagnosis. Hanya angka dan kode (jumlah halaman/karakter, hitungan per jenis,
    // alasan item dibuang). TIDAK ada isi PDF atau data pribadi.
    this.log({
      event: 'import_done',  // Jenis catatan log
      method,  // Metode: ai atau rules
      model,  // Model yang menjawab
      aiFailed,  // AI gagal atau tidak
      aiError,  // Nama galat AI
      durationMs: clock() - startedAt,  // Durasi total (ms)
      aiMs,  // Durasi langkah AI (ms)
      pages: pages.length,  // Jumlah halaman
      chars: text.length,  // Jumlah karakter teks (bukan isinya)
      // Nomor halaman saja (tanpa isi): halaman tanpa lapisan teks dan halaman yang berhasil dibaca dengan OCR.
      sparsePages,
      ocrPages: ocrPageNumbers,  // Halaman yang diganti OCR
      // Hitungan item per kategori (hanya angka, tanpa isi).
      counts: {
        experiences: preview.experiences.length,  // Pengalaman
        education: preview.education.length,  // Pendidikan
        certifications: preview.certifications.length,  // Sertifikat
        awards: preview.achievements.filter((a) => a.category === 'award').length,  // Penghargaan
        publications: preview.achievements.filter((a) => a.category === 'publication').length,  // Publikasi
        skills: preview.skills.filter((k) => k.category !== 'language').length,  // Skill selain bahasa
        languages: preview.skills.filter((k) => k.category === 'language').length,  // Bahasa
      },
      dropped: preview.meta.dropped,  // Jumlah item terbuang menurut meta
      // Hitungan per kode alasan item terbuang (tanpa isi PDF), untuk mendiagnosis impor yang kehilangan item.
      dropReasons: result.dropReasons,
      emptySections: missing,  // Bagian kosong yang dilaporkan
    })
    // Kembalikan pratinjau ke route untuk ditampilkan dan dikonfirmasi pengguna.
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
    // Susun satu baris log: awalan tetap lalu JSON.
    const line = `[linkedin-import] ${JSON.stringify(entry)}`
    // Bila ada penulis log injeksi (tes), pakai itu.
    if (this.deps.log) this.deps.log(line)
    // Kalau tidak, tulis ke console.log (tampil di log layanan).
    else console.log(line)
  }
}

// Instance tunggal (singleton) tanpa dependensi khusus = konfigurasi produksi. Diimpor oleh api/routes/profile-import.ts
// sebagai nilai bawaan `importer` (tes rute menggantinya lewat opsi plugin). Mirip binding singleton di service container Laravel.
export const linkedInImportService = new LinkedInImportService()
