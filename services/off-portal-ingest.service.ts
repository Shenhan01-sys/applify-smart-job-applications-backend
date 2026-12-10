/**
 * ============================================================================
 * off-portal-ingest.service.ts : otak pratinjau "Impor Off-Portal"
 * (caption, tautan, poster/OCR, QR -> daftar kandidat lowongan)
 * ============================================================================
 *
 * PERAN FILE
 * Menerima masukan mentah dari pengguna (teks caption yang ditempel, tautan,
 * teks hasil OCR poster, tautan hasil baca QR) lalu menghasilkan PRATINJAU:
 * daftar kandidat lowongan (ParsedOffPortalJob) lengkap dengan posisi,
 * perusahaan, lokasi, tautan/email lamaran, klasifikasi kanal lamaran, laporan
 * anti-penipuan, dan daftar peringatan. File ini TIDAK menulis ke database;
 * penulisan dilakukan terpisah oleh off-portal-save.service.ts setelah
 * pengguna memilih kandidat.
 * Ada dua pintu masuk:
 * - parseOffPortalPosting()         : murni aturan, sinkron (tanpa jaringan).
 * - parseOffPortalPostingWithAi()   : menjalankan aturan, lalu (a) membaca
 *   halaman tautan lowongan bila masukan hanya tautan, atau (b) memanggil
 *   cadangan AI bila aturan gagal. Keduanya TIDAK PERNAH melempar galat karena
 *   AI/halaman: kegagalan berarti memakai hasil aturan apa adanya.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh route `POST /api/jobs/off-portal/parse`
 *   (api/routes/jobs.ts, fungsi jobRoutes, sekitar baris 342-361) setelah
 *   route menggabungkan caption + hasil OCR poster + tautan QR. Route juga
 *   mengimpor MAX_OFF_PORTAL_QR_URLS, MAX_OFF_PORTAL_TEXT_CHARS dan tipe
 *   OffPortalSourceType dari file ini.
 * - off-portal-save.service.ts mengimpor MAX_OFF_PORTAL_CANDIDATES,
 *   MAX_OFF_PORTAL_TEXT_CHARS, buildPublicationFingerprint dan OffPortalSourceType.
 * - File ini memanggil: off-portal-extract.ts (semua pembaca teks: posisi,
 *   perusahaan, lokasi, tautan), off-portal-ai.service.ts (cadangan AI),
 *   off-portal-page-fetch.ts (baca halaman tautan), apply-channel.ts
 *   (klasifikasi kanal, validasi tautan/email), dan job-safety.service.ts
 *   (laporan anti-penipuan).
 *
 * ANALOGI LARAVEL
 * Seperti sebuah Service/Action class besar yang dipanggil Controller:
 * input -> transformasi -> array hasil. Mirip "Form Request + transformer"
 * sekaligus: membersihkan input kotor lalu membentuk DTO (ParsedOffPortalJob)
 * yang dikembalikan sebagai JSON. Tidak ada Eloquent/DB di sini.
 *
 * DAFTAR ISI
 * - Tipe: OffPortalSourceType, OffPortalParseInput, ParsedOffPortalJob,
 *   OffPortalSocialPost, OffPortalParseResult, JobBase, JobSpec, AiMergeContext, Analysis
 * - Konstanta: MAX_OFF_PORTAL_TEXT_CHARS, MAX_OFF_PORTAL_QR_URLS, pesan peringatan
 * - buildPublicationFingerprint()  : hash SHA-256 untuk deteksi duplikat
 * - detectFormProvider(), isWhatsAppUrl() : pengenal jenis tautan
 * - buildJob()                     : membangun satu kandidat dari bidang yang sudah ditentukan
 * - blockApplyScan(), jobsFromCompanyBlocks() : jalur tempelan multi-perusahaan
 * - analyzeOffPortalPosting()      : inti parser aturan (satu tempelan)
 * - parseOffPortalPosting()        : pintu masuk sinkron
 * - enrichFromPage()               : isi bidang dari halaman tautan
 * - mergeAiCandidates()            : gabungkan hasil AI ke hasil aturan
 * - parseOffPortalPostingWithAi()  : pintu masuk lengkap (aturan + halaman + AI)
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa parser berbasis aturan dulu, bukan langsung AI?
 * J: Aturan bersifat deterministik, gratis, cepat, dan tidak mengirim data ke
 *    pihak lain. AI hanya cadangan bila aturan gagal membaca lowongan yang
 *    jelas ada di teks, dan jawabannya divalidasi ketat (off-portal-ai.service.ts).
 * T: Kenapa tautan postingan Instagram/X tidak dipakai untuk melamar?
 * J: Itu hanya sumber (butuh login, bukan formulir lamaran). Tautan itu
 *    disimpan di `socialPosts` dan peringatan meminta pengguna menempel caption.
 *    Lamaran lewat LinkedIn juga diberi peringatan "lamar manual".
 * T: Bagaimana duplikat dikenali?
 * J: Tiap kandidat punya `publicationFingerprint`, hash SHA-256 dari
 *    judul, perusahaan, tautan, email, dan 400 karakter awal deskripsi
 *    (huruf kecil, spasi dirapatkan). Dipakai saat penyimpanan.
 * T: Apa yang terjadi bila tempelan berisi banyak perusahaan?
 * J: splitCompanyBlocks memecahnya menjadi blok; tiap blok dibaca sendiri dan
 *    TIDAK pernah meminjam tautan/email/perusahaan blok lain. Cadangan AI
 *    sengaja tidak dipakai di jalur ini karena AI bisa salah menempelkan
 *    posisi ke perusahaan lain. Batas 50 kandidat per tempelan.
 * Catatan untuk pembaca: bagian komentar lama di bawah menyebut "Tidak pernah
 * mengambil isi URL". Itu berlaku untuk fungsi aturan (parseOffPortalPosting).
 * Sejak perbaikan UAT-015, parseOffPortalPostingWithAi bisa membaca halaman
 * tautan lewat opsi `pageFetch` (lihat enrichFromPage).
 */
// Modul bawaan Node.js untuk kriptografi: dipakai createHash('sha256') di
// buildPublicationFingerprint dan randomUUID() untuk id kelompok sumber.
import crypto from 'node:crypto'
// Dari apply-channel.ts: SOCIAL_POST_PLATFORM_LABELS (label ramah pengguna per
// platform), classifyJobChannel (public_ats / email_direct / auth_portal /
// external_web), detectSocialPostPlatform, extractApplyEmail, isLinkedInUrl,
// isPublicHttpUrl, serta tipe ChannelClassification dan SocialPostPlatform.
import {
  SOCIAL_POST_PLATFORM_LABELS,  // nama platform media sosial untuk pesan ke pengguna
  classifyJobChannel,  // klasifikasi saluran melamar (email, tautan, WhatsApp, dan sebagainya)
  detectSocialPostPlatform,  // deteksi tautan postingan media sosial
  extractApplyEmail,  // ambil email melamar dari teks
  isLinkedInUrl,  // cek tautan LinkedIn
  isPublicHttpUrl,  // cek URL web publik yang aman
  type ChannelClassification,  // tipe hasil klasifikasi saluran
  type SocialPostPlatform,  // tipe platform media sosial
} from './apply-channel.js'  // modul penyedia fungsi pendeteksi saluran melamar
// Penilai risiko lowongan (indikasi penipuan); mengembalikan JobSafetyReport.
import { assessJobSafety, type JobSafetyReport } from './job-safety.service.js'
// Dari off-portal-extract.ts (pembaca teks berbasis aturan): batas jumlah,
// placeholder bawaan, pembaca tautan/perusahaan/lokasi/posisi, pemecah
// caption jadi baris dan blok perusahaan, serta perbaikan tautan terpotong.
// Tipe-tipenya (CaptionLine, CompanyBlock, UrlScan, ...) hanya untuk kompilasi.
import {
  MAX_OFF_PORTAL_CANDIDATES,  // batas jumlah kandidat per teks
  MAX_OFF_PORTAL_ROLES,  // batas jumlah posisi per perusahaan
  OFF_PORTAL_COMPANY_PLACEHOLDER,  // teks pengganti bila perusahaan tidak terbaca
  OFF_PORTAL_LOCATION_DEFAULT,  // lokasi bawaan bila tidak terbaca
  OFF_PORTAL_TITLE_PLACEHOLDER,  // teks pengganti bila judul tidak terbaca
  completeUrlsFirst,  // urutkan tautan utuh sebelum yang terpotong
  extractBlockCompany,  // ambil nama perusahaan dari satu blok
  extractCompanyName,  // ambil nama perusahaan dari seluruh teks
  extractLocationValue,  // ambil nilai lokasi
  extractRoleTitles,  // ambil daftar posisi
  isTruncatedUrlText,  // cek tautan yang terpotong
  maskTruncatedUrls,  // samarkan tautan terpotong dalam teks
  mergeUrlScans,  // gabungkan beberapa hasil pindai tautan
  normalizeCopiedPostText,  // rapikan teks salinan dari media sosial
  repairTruncatedUrl,  // perbaiki tautan terpotong
  scanApplyKeyUrls,  // pindai tautan melamar berdasarkan kata kunci
  scanTextUrls,  // pindai semua tautan dalam teks
  splitCaptionLines,  // pecah teks menjadi baris keterangan
  splitCompanyBlocks,  // pecah teks menjadi blok per perusahaan
  type CaptionLine,  // tipe baris keterangan
  type CompanyBlock,  // tipe blok perusahaan
  type ExtractedCompanySource,  // tipe asal nama perusahaan
  type UrlScan,  // tipe hasil pindai tautan
} from './off-portal-extract.js'  // modul penyedia fungsi pengurai teks lowongan
// Dari cadangan AI: batas waktu, validasi jawaban model, penentu kapan AI
// dipanggil, pagar waktu, dan tipe kandidat/extractor.
import {
  OFF_PORTAL_AI_TIMEOUT_MS,  // batas waktu panggilan AI
  normalizeOffPortalAiOutput,  // rapikan keluaran AI menjadi kandidat yang aman
  offPortalAiTriggers,  // penentu kapan AI perlu dipanggil
  withOffPortalAiTimeout,  // bungkus panggilan AI dengan batas waktu
  type OffPortalAiCandidate,  // tipe kandidat dari AI
  type OffPortalAiExtractor,  // tipe fungsi ekstraksi AI
} from './off-portal-ai.service.js'  // modul penyedia pemanggil AI
// Dari pembaca halaman: isSafePageFetchUrl (cek URL aman dibuka server) dan tipe
// JobPageFetcher / JobPageMetadata.
import { isSafePageFetchUrl, type JobPageFetcher, type JobPageMetadata } from './off-portal-page-fetch.js'

/**
 * Parser deterministik pratinjau ingesti lowongan off-portal (link, caption media sosial, teks poster/OCR,
 * dan tautan hasil baca QR) — fondasi 47.3 P0-01 & 48.4 BS-P3-08.
 *
 * Sifat:
 *   - Stateless (tidak menulis ke database sebelum migrasi privat DRAFT_2026-11-26_private_offportal_jobs.sql diterapkan).
 *   - Tidak pernah mengambil isi URL. Instagram, X, Facebook, dan LinkedIn meminta login, jadi captionnya harus ditempel pengguna.
 *   - Mendukung poster multi-role: satu unggahan menghasilkan 1..N kandidat lowongan dengan `source_group_id` sama
 *     dan `publication_fingerprint` deterministik per (peran + perusahaan + kontak/URL).
 *   - Mendukung tempelan multi-perusahaan (utas X "1. @akun - roles: ... - apply: ..."): tiap butir bernomor dibaca sebagai
 *     kelompok sendiri dengan perusahaan, posisi, lokasi, tautan, dan deskripsinya sendiri. Kandidat tidak pernah mewarisi
 *     tautan, email, atau perusahaan dari butir lain. Batas 50 kandidat per tempelan (`MAX_OFF_PORTAL_CANDIDATES`);
 *     kelebihannya dilaporkan di `warnings` beserta jumlah aslinya.
 *   - Memvalidasi setiap URL (sumber, teks, QR) lewat `isPublicHttpUrl` agar URL privat/IP/javascript: ditolak.
 *   - Tautan postingan media sosial tidak pernah dijadikan tautan lamaran. Tautan LinkedIn diberi peringatan lamar manual.
 *   - Tautan yang terpotong elipsis ("wirexapp.com/company/career…", salinan web X) tidak pernah disimpan utuh dan tidak pernah
 *     memuat "…" atau "%E2%80%A6". Yang disimpan hanya bagian sampai `/` terakhir (atau tidak ada bila sulit dipercaya), dan
 *     kandidatnya diberi `TRUNCATED_URL_WARNING` beserta ringkasannya di `warnings` hasil.
 *   - Menyertakan deteksi kontak WhatsApp (`wa.me` / `api.whatsapp.com`), formulir eksternal (Google Form/Typeform/Tally),
 *     email HR, klasifikasi kanal, serta laporan anti-scam (`assessJobSafety`).
 *   - Ekstraksi posisi, perusahaan, dan lokasi ada di `off-portal-extract.ts`.
 *   - `parseOffPortalPosting` murni aturan dan sinkron. `parseOffPortalPostingWithAi` menjalankannya, lalu memanggil cadangan AI
 *     (`off-portal-ai.service.ts`) hanya bila aturan gagal membaca lowongan. Kandidat bertanda `extraction: 'rules' | 'ai'`.
 */

// Asal masukan: tautan saja, poster (gambar), atau caption (teks tempel).
// Nilai ini disimpan sebagai `platform_source`/`source_type` saat disimpan.
export type OffPortalSourceType = 'off_portal_link' | 'off_portal_poster' | 'off_portal_caption'

// Masukan parser. Semua field opsional karena pengguna bisa memberi kombinasi apa pun:
// rawText (caption/OCR), sourceUrl (tautan), qrUrls (hasil baca QR), companyHint /
// locationHint (petunjuk dari formulir), sourceGroupId (kelompok sumber yang sama).
export interface OffPortalParseInput {
  rawText?: string  // teks mentah dari pengguna
  sourceUrl?: string  // tautan sumber
  sourceType?: OffPortalSourceType  // jenis sumber: tautan, poster, atau keterangan
  qrUrls?: string[]  // tautan hasil baca QR
  companyHint?: string  // petunjuk nama perusahaan dari pengguna
  locationHint?: string  // petunjuk lokasi dari pengguna
  sourceGroupId?: string  // ID kelompok bila hasil beberapa unggahan digabung
}

// Bidang yang tidak terbaca dan memakai nilai bawaan; 'title'/'company'/'location'.
export type OffPortalUnreadField = 'title' | 'company' | 'location'
/** Bidang yang bisa diisi cadangan AI. */
// Bidang yang bisa diisi AI; ditambah tautan dan email lamaran.
export type OffPortalAiField = 'title' | 'company' | 'location' | 'applyUrl' | 'applyEmail'
// Siapa yang menghasilkan kandidat: 'rules' (parser aturan) atau 'ai'.
export type OffPortalExtraction = 'rules' | 'ai'

// Satu kandidat lowongan hasil parsing (yang ditampilkan di pratinjau dan dikirim
// balik klien ke route simpan). `channel` = klasifikasi cara melamar, `safety` =
// laporan anti-penipuan, `unreadFields` = bidang yang perlu dicek pengguna.
export interface ParsedOffPortalJob {
  title: string  // judul posisi
  company: string  // perusahaan
  location: string  // lokasi
  description: string  // deskripsi
  sourceType: OffPortalSourceType  // jenis sumber
  sourceGroupId: string  // ID kelompok sumber
  publicationFingerprint: string  // sidik jari untuk deteksi duplikat
  applyUrl: string | null  // tautan melamar
  applyEmail: string | null  // email melamar
  whatsappUrl: string | null  // tautan WhatsApp
  formProvider: 'google_forms' | 'typeform' | 'tally' | 'airtable' | null  // penyedia formulir bila tautannya formulir
  channel: ChannelClassification  // saluran melamar hasil klasifikasi
  safety: JobSafetyReport  // laporan keamanan lowongan
  /** Bidang yang tidak terbaca dari teks dan memakai nilai bawaan; pengguna perlu memeriksanya. */
  unreadFields: OffPortalUnreadField[]
  /** Peringatan khusus lowongan ini, mis. LinkedIn wajib dilamar manual. */
  warnings: string[]
  /** Sumber kandidat: parser aturan, atau cadangan AI (hanya bila parser aturan gagal membaca lowongan). */
  extraction: OffPortalExtraction
  /** Bidang yang diisi AI (kosong bila `extraction` 'rules'). Isinya perlu diperiksa pengguna. */
  aiFields: OffPortalAiField[]
}

// Satu tautan postingan media sosial yang ditemukan (hanya sumber, bukan tautan lamaran).
export interface OffPortalSocialPost {
  url: string  // tautan postingan
  platform: SocialPostPlatform  // platform media sosial
  label: string  // nama platform untuk pengguna
}

// Hasil parsing untuk satu tempelan: kandidat, URL yang diterima/ditolak,
// tautan sosial, penanda perlu-caption, dan peringatan tingkat hasil.
export interface OffPortalParseResult {
  sourceGroupId: string  // ID kelompok sumber
  sourceType: OffPortalSourceType  // jenis sumber
  acceptedUrls: string[]  // tautan yang diterima
  rejectedUrls: string[]  // tautan yang ditolak
  jobs: ParsedOffPortalJob[]  // daftar lowongan hasil baca
  /** Tautan postingan media sosial yang ditemukan. Bukan tautan lamaran, hanya sumber. */
  socialPosts: OffPortalSocialPost[]
  /** true bila hanya ada tautan postingan sosial tanpa teks: pengguna harus menempel caption. */
  needsCaption: boolean
  warnings: string[]  // daftar peringatan untuk pengguna
}

// Batas panjang teks tempelan (12_000 = 12000 karakter). Route menolak yang
// lebih panjang (400 'off_portal_text_too_long'); parser memotong sisanya.
export const MAX_OFF_PORTAL_TEXT_CHARS = 12_000
// Batas jumlah tautan QR yang diproses (10).
export const MAX_OFF_PORTAL_QR_URLS = 10
// Re-export: meneruskan konstanta dan fungsi dari off-portal-extract.ts agar
// file lain cukup mengimpor dari sini. Bukan kode baru.
export { MAX_OFF_PORTAL_CANDIDATES, MAX_OFF_PORTAL_ROLES, extractRoleTitles }

// Pesan peringatan tetap untuk lowongan LinkedIn (Applify tidak melamar otomatis di LinkedIn).
export const LINKEDIN_MANUAL_APPLY_WARNING =
  'Lowongan LinkedIn wajib dilamar manual di LinkedIn. Applify tidak mengisi atau mengirim lamaran di LinkedIn, jadi simpan lowongannya lalu lamar sendiri lewat tautannya.'  // peringatan: LinkedIn harus dilamar manual

// Pesan peringatan per kandidat bila tautan di caption terpotong ("…").
export const TRUNCATED_URL_WARNING = 'Tautan di caption terpotong; buka postingan asli untuk tautan lengkap.'

/**
 * Membuat kalimat ringkasan tautan terpotong untuk tingkat hasil.
 * Bila hanya sebagian lowongan yang terkena, ditambahkan "pada X dari Y lowongan".
 * Parameter: truncatedJobs (jumlah kandidat terkena), totalJobs (jumlah kandidat).
 */
/** Ringkasan di tingkat hasil. Bila semua lowongan terkena, jumlahnya tidak disebut supaya tetap benar setelah cadangan AI mengubah jumlah kandidat. */
export function truncatedUrlSummary(truncatedJobs: number, totalJobs: number): string {
  // Bagian kalimat tentang jumlah lowongan yang terpotong, bila tidak semua
  const scope = truncatedJobs < totalJobs ? ` pada ${truncatedJobs} dari ${totalJobs} lowongan` : ''
  // Pesan ringkasan tautan terpotong
  return `Ada tautan di caption yang terpotong${scope}. Applify hanya menyimpan bagian tautan yang masih utuh, atau tidak menyimpan tautan bila tidak ada yang utuh. Buka postingan asli untuk tautan lengkap.`
}

// Label bahasa Indonesia untuk tiap bidang yang diisi AI (dipakai di pesan peringatan).
// `Record<OffPortalAiField, string>` memaksa SEMUA nilai OffPortalAiField punya label.
const AI_FIELD_LABELS: Record<OffPortalAiField, string> = {
  title: 'posisi',  // label posisi
  company: 'perusahaan',  // label perusahaan
  location: 'lokasi',  // label lokasi
  applyUrl: 'tautan lamaran',  // label tautan lamaran
  applyEmail: 'email lamaran',  // label email lamaran
}

// Peringatan tingkat hasil bila ada kandidat yang diisi AI.
export const OFF_PORTAL_AI_RESULT_WARNING =
  'Sebagian isi lowongan dibaca dengan bantuan AI karena aturan sederhana tidak menemukannya. Periksa posisi, perusahaan, dan lokasinya sebelum menyimpan.'  // peringatan bahwa sebagian isi dibaca AI

// Peringatan per kandidat: menyebut bidang apa saja yang dibaca AI.
function aiJobWarning(fields: readonly OffPortalAiField[]): string {
  // Peringatan: bidang yang dibaca AI
  return `Dibaca dengan bantuan AI karena aturan sederhana tidak menemukannya: ${fields.map((f) => AI_FIELD_LABELS[f]).join(', ')}. Periksa sebelum menyimpan.`
}

// Pesan bila hanya tautan postingan sosial yang ditempel tanpa caption. Memakai
// Set untuk menghilangkan label kembar ("[...new Set(...)]" = daftar unik).
export function buildSocialCaptionRequiredMessage(posts: OffPortalSocialPost[]): string {
  // Platform unik yang ditemukan
  const labels = [...new Set(posts.map((p) => p.label))].join(', ')
  // Pesan: tautan butuh login, minta pengguna menempel caption
  return `Tautan postingan ${labels} tidak bisa dibaca otomatis karena platform itu meminta login. Buka postingannya, salin caption lengkapnya, lalu tempel di kolom caption. Tautan postingan bukan tautan lamaran, jadi tidak dipakai untuk melamar.`
}

// Host WhatsApp yang dianggap kontak WhatsApp (bukan tautan formulir lamaran).
const WHATSAPP_HOSTS = new Set(['wa.me', 'api.whatsapp.com', 'chat.whatsapp.com'])

// Mengenali penyedia formulir dari host tautan: Google Forms, Typeform, Tally,
// Airtable. Mengembalikan null bila bukan salah satunya atau URL tidak valid.
// Catatan: `.replace(/^www\./, '')` membuang awalan "www." sebelum membandingkan host.
function detectFormProvider(rawUrl: string | null): ParsedOffPortalJob['formProvider'] {
  if (!rawUrl) return null  // tanpa tautan: tidak ada penyedia
  try {  // coba urai tautan
    // Objek URL
    const u = new URL(rawUrl)
    // Host tanpa awalan www
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (host === 'forms.gle' || (host === 'docs.google.com' && u.pathname.includes('/forms/'))) return 'google_forms'  // Google Forms
    if (host === 'typeform.com' || host.endsWith('.typeform.com')) return 'typeform'  // Typeform
    if (host === 'tally.so') return 'tally'  // Tally
    if (host === 'airtable.com' || host.endsWith('.airtable.com')) return 'airtable'  // Airtable
    // Bukan penyedia formulir yang dikenal
    return null
  } catch {  // URL tidak valid
    // Tidak ada penyedia
    return null
  }
}

// Apakah tautan adalah tautan WhatsApp. Catatan: apply-channel.ts juga punya
// fungsi bernama isWhatsAppUrl dengan cara pencocokan sedikit berbeda (mencakup
// subdomain); file ini memakai versi lokalnya sendiri.
function isWhatsAppUrl(rawUrl: string): boolean {
  try {  // coba urai tautan
    // Host tanpa awalan www
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
    // WhatsApp bila host ada di daftar
    return WHATSAPP_HOSTS.has(host)
  } catch {  // URL tidak valid
    // Bukan WhatsApp
    return false
  }
}

/**
 * Membuat "sidik jari" penerbitan lowongan (deteksi duplikat).
 *
 * @param parts Judul, perusahaan, tautan lamaran, email lamaran, deskripsi.
 * @returns String heksadesimal SHA-256 sepanjang 64 karakter.
 *
 * Langkah: tiap bagian dinormalisasi (huruf kecil, spasi berulang jadi satu,
 * trim; null jadi ''), deskripsi dipotong 400 karakter pertama, semua digabung
 * dengan '|' lalu di-hash SHA-256.
 * Kalau diubah: mengubah rumus ini mengubah fingerprint SEMUA lowongan baru,
 * sehingga lowongan yang sama dengan yang sudah tersimpan tidak lagi dikenali
 * sebagai duplikat oleh off-portal-save.service.ts. Perubahan deskripsi
 * setelah karakter ke-400 tidak memengaruhi hasil.
 */
export function buildPublicationFingerprint(parts: {
  title: string  // judul
  company: string  // perusahaan
  applyUrl: string | null  // tautan melamar
  applyEmail: string | null  // email melamar
  description: string  // deskripsi
}): string {  // hasil: sidik jari SHA-256 dalam heksadesimal
  // Fungsi bantu lokal: `String(s ?? '')` mengubah null/undefined jadi '' lalu
  // dinormalisasi; dipakai untuk setiap bagian.
  const norm = (s: string | null | undefined) =>
    String(s ?? '')  // rapikan teks
      .toLowerCase()  // huruf kecil
      .replace(/\s+/g, ' ')  // rapatkan spasi
      .trim()  // buang spasi di ujung
  // Gabungkan judul, perusahaan, tautan, email, dan 400 huruf pertama deskripsi; pemisah garis tegak mencegah dua bidang menyatu
  const payload = [
    norm(parts.title),  // judul
    norm(parts.company),  // perusahaan
    norm(parts.applyUrl),  // tautan melamar
    norm(parts.applyEmail),  // email melamar
    norm(parts.description).slice(0, 400),  // potongan deskripsi
  ].join('|')  // satukan dengan pemisah
  // Hitung sidik jari SHA-256; lowongan yang sama selalu menghasilkan sidik jari yang sama
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
}

// Konteks dasar yang sama untuk semua kandidat dari satu tempelan: jenis sumber,
// id kelompok sumber, dan waktu sekarang.
interface JobBase {
  sourceType: OffPortalSourceType  // jenis sumber
  sourceGroupId: string  // ID kelompok sumber
  now: Date  // waktu pemrosesan
}

// "Spesifikasi" satu kandidat: bidang-bidang yang sudah ditentukan (oleh aturan,
// halaman, atau AI) yang akan dirakit buildJob menjadi ParsedOffPortalJob.
interface JobSpec {
  title: string  // judul
  company: string  // perusahaan
  location: string  // lokasi
  locationFound: boolean  // true bila lokasi terbaca dari teks
  description: string  // deskripsi
  applyUrl: string | null  // tautan melamar
  applyEmail: string | null  // email melamar
  whatsappUrl: string | null  // tautan WhatsApp
  extraction?: OffPortalExtraction  // cara baca: aturan atau AI
  aiFields?: OffPortalAiField[]  // bidang yang diisi AI
  /** Teks lowongan memuat tautan yang terpotong elipsis. */
  urlTruncated?: boolean
  /** Peringatan tambahan untuk kandidat ini (mis. diisi dari halaman lowongan). */
  extraWarnings?: string[]
}

/**
 * Merakit satu ParsedOffPortalJob dari bidang yang sudah ditentukan. Dipakai
 * bersama oleh jalur aturan (satu lowongan dan multi-perusahaan), pembaca
 * halaman, dan cadangan AI.
 *
 * @param base Konteks dasar (jenis sumber, id kelompok, waktu).
 * @param s    Spesifikasi kandidat.
 * @returns ParsedOffPortalJob lengkap.
 *
 * Langkah: (1) klasifikasikan kanal lamaran lewat classifyJobChannel (tautan
 * ATS terpotong di deskripsi disamarkan dulu oleh maskTruncatedUrls);
 * (2) nilai risiko lewat assessJobSafety; (3) tandai bidang yang belum terbaca
 * (posisi/perusahaan masih placeholder, lokasi tidak ditemukan); (4) kumpulkan
 * peringatan (LinkedIn, tautan terpotong, bidang diisi AI, peringatan tambahan);
 * (5) hitung fingerprint; (6) deteksi penyedia formulir.
 * Efek samping: tidak ada (fungsi murni). Kalau diubah: bidang di objek hasil
 * adalah kontrak dengan frontend dan route simpan; menghapus satu bidang bisa
 * merusak tampilan pratinjau atau penyimpanan.
 */
/** Satu kandidat dari bidang yang sudah ditentukan. Dipakai bersama oleh jalur aturan (satu lowongan, multi-perusahaan) dan cadangan AI. */
function buildJob(base: JobBase, s: JobSpec): ParsedOffPortalJob {
  // Klasifikasikan saluran melamar
  const channel = classifyJobChannel({
    platform_source: base.sourceType,  // jenis sumber
    external_url: s.applyUrl,  // tautan melamar
    apply_email: s.applyEmail,  // email melamar
    // Tautan ATS yang terpotong di deskripsi tidak boleh menjadi tautan lamaran hasil klasifikasi.
    description: maskTruncatedUrls(s.description),
  })
  // Nilai keamanan lowongan (penipuan, biaya, dan sejenisnya)
  const safety = assessJobSafety(
    {  // data lowongan yang dinilai
      title: s.title,  // judul
      company: s.company,  // perusahaan
      description: s.description,  // deskripsi
      external_url: s.applyUrl,  // tautan melamar
      apply_email: s.applyEmail,  // email melamar
      posted_at: base.now.toISOString(),  // waktu terbit
    },
    base.now,  // waktu acuan
  )
  // Bidang yang tidak terbaca
  const unreadFields: OffPortalUnreadField[] = []
  if (s.title === OFF_PORTAL_TITLE_PLACEHOLDER) unreadFields.push('title')  // judul memakai teks pengganti
  if (s.company === OFF_PORTAL_COMPANY_PLACEHOLDER) unreadFields.push('company')  // perusahaan memakai teks pengganti
  if (!s.locationFound) unreadFields.push('location')  // lokasi tidak ditemukan
  // Bidang yang diisi AI
  const aiFields = s.aiFields ?? []
  // Peringatan untuk pengguna
  const warnings: string[] = []
  if (isLinkedInUrl(s.applyUrl)) warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)  // LinkedIn: lamar manual
  if (s.urlTruncated) warnings.push(TRUNCATED_URL_WARNING)  // tautan terpotong
  if (aiFields.length > 0) warnings.push(aiJobWarning(aiFields))  // ada bidang yang diisi AI
  if (s.extraWarnings) warnings.push(...s.extraWarnings)  // peringatan tambahan
  // Susun lowongan hasil
  return {
    title: s.title,  // judul
    company: s.company,  // perusahaan
    location: s.location,  // lokasi
    description: s.description,  // deskripsi
    sourceType: base.sourceType,  // jenis sumber
    sourceGroupId: base.sourceGroupId,  // ID kelompok
    publicationFingerprint: buildPublicationFingerprint({  // sidik jari untuk deteksi duplikat
      title: s.title,  // judul
      company: s.company,  // perusahaan
      applyUrl: s.applyUrl,  // tautan melamar
      applyEmail: s.applyEmail,  // email melamar
      description: s.description,  // deskripsi
    }),
    applyUrl: s.applyUrl,  // tautan melamar
    applyEmail: s.applyEmail,  // email melamar
    whatsappUrl: s.whatsappUrl,  // tautan WhatsApp
    formProvider: detectFormProvider(s.applyUrl),  // penyedia formulir
    channel,  // saluran melamar
    safety,  // laporan keamanan
    unreadFields,  // bidang yang tidak terbaca
    warnings,  // peringatan
    extraction: s.extraction ?? 'rules',  // cara baca: aturan kecuali AI mengisinya
    aiFields,  // bidang yang diisi AI
  }
}

/**
 * (Ringkasan) Memindai tautan lamaran hanya dari satu blok perusahaan: gabung
 * hasil pemindaian kunci "apply:" dan semua URL di blok, utamakan tautan utuh,
 * lalu saring hanya yang publik dan bukan postingan media sosial.
 * Mengembalikan UrlScan { urls, truncatedCount }.
 */
/**
 * Tautan lamaran dari satu blok perusahaan: hanya URL di blok itu (kunci "apply:" dulu), publik, dan bukan postingan sosial.
 * Tautan utuh didahulukan atas bagian utuh dari tautan terpotong.
 */
function blockApplyScan(lines: CaptionLine[], blockText: string): UrlScan {
  // Gabungkan tautan dari baris kunci melamar dan seluruh teks blok
  const scan = mergeUrlScans(scanApplyKeyUrls(lines), scanTextUrls(blockText))
  // Tautan utuh didahulukan; hanya URL publik yang bukan postingan media sosial
  const urls = completeUrlsFirst(scan.urls).filter((t) => isPublicHttpUrl(t.url) && !detectSocialPostPlatform(t.url))
  // Kembalikan tautan dan jumlah yang terpotong
  return { urls, truncatedCount: scan.truncatedCount }
}

/**
 * (Ringkasan) Membangun kandidat untuk tempelan multi-perusahaan. Per blok:
 * baca baris, tautan (WhatsApp dipisah dari tautan lamaran), email, perusahaan,
 * lokasi, dan daftar posisi; setiap posisi menjadi satu kandidat. Batas 50
 * kandidat; bila ada yang terpotong, ditambahkan peringatan ke array `warnings`
 * (parameter yang diubah langsung / efek samping).
 *
 * Catatan: bila satu blok hanya punya tautan WhatsApp, `applyUrl` ikut berisi
 * tautan WhatsApp itu (karena `?? urls[0]`).
 */
/**
 * Kandidat dari tempelan multi-perusahaan. Setiap blok dibaca sendiri: perusahaan (nama tanpa @), posisi, lokasi, tautan
 * lamaran, email, dan deskripsi hanya dari teks blok itu. Blok tanpa tautan atau email tidak meminjam milik blok lain;
 * kanalnya dibiarkan kosong supaya pengguna melihatnya apa adanya. `locationHint` hanya mengisi blok tanpa lokasi.
 */
function jobsFromCompanyBlocks(blocks: CompanyBlock[], base: JobBase, locationHint: string | undefined, warnings: string[]): ParsedOffPortalJob[] {
  // Petunjuk lokasi dari pengguna, dipotong 120 huruf
  const hint = locationHint?.trim() ? locationHint.trim().slice(0, 120) : ''
  // Daftar lowongan hasil
  const jobs: ParsedOffPortalJob[] = []
  // Total posisi di semua blok (sebelum dibatasi)
  let total = 0
  // Nomor blok terakhir yang masih tertampung
  let lastCompany = 0
  // `forEach((block, index) => ...)`: iterasi tiap blok perusahaan; `index`
  // dipakai menghitung "perusahaan ke-N" pada peringatan batas.
  blocks.forEach((block, index) => {
    // Baris blok
    const lines = splitCaptionLines(block.text)
    // Hasil pindai tautan blok
    const scan = blockApplyScan(lines, block.text)
    // Daftar URL blok
    const urls = scan.urls.map((t) => t.url)
    // Tautan WhatsApp di blok
    const whatsappUrl = urls.find(isWhatsAppUrl) ?? null
    // Tautan lamaran = tautan pertama yang BUKAN WhatsApp; bila tidak ada,
    // tautan pertama apa pun; bila tidak ada, null. `?? ` berantai memilih
    // nilai pertama yang tidak null.
    const applyUrl = urls.find((u) => !isWhatsAppUrl(u)) ?? urls[0] ?? null
    // Email melamar blok
    const applyEmail = extractApplyEmail(block.text)
    // Nama perusahaan blok
    const company = extractBlockCompany(lines, applyUrl).name
    // Lokasi blok
    const loc = extractLocationValue(lines, block.text)
    // Lokasi dari blok bila ditemukan; bila tidak, pakai petunjuk lokasi dari
    // pengguna (hint); bila tidak ada keduanya, nilai bawaan dari extract.
    const location = loc.found || !hint ? loc.value : hint
    // Daftar posisi di blok
    const titles = extractRoleTitles(block.text, MAX_OFF_PORTAL_CANDIDATES)
    // Hitung total posisi
    total += titles.length
    // Satu kandidat per posisi di blok, sampai batas 50 total.
    for (const title of titles) {
      if (jobs.length >= MAX_OFF_PORTAL_CANDIDATES) break  // sudah mencapai batas kandidat: berhenti
      // Buat lowongan untuk tiap posisi
      jobs.push(
        buildJob(base, {  // buat lowongan untuk posisi ini
          title,  // judul posisi
          company,  // perusahaan blok
          location,  // lokasi
          locationFound: loc.found || Boolean(hint),  // true bila lokasi ditemukan atau dari petunjuk
          description: block.text,  // deskripsi: teks blok
          applyUrl,  // tautan melamar
          applyEmail,  // email melamar
          whatsappUrl,  // tautan WhatsApp
          urlTruncated: scan.truncatedCount > 0,  // tautan terpotong
        }),
      )
      // Catat blok terakhir yang tertampung
      lastCompany = index + 1
    }
  })
  // Bila jumlah posisi yang ditemukan melebihi yang ditampilkan, beri tahu pengguna.
  if (total > jobs.length) {
    // Beri tahu pengguna bahwa sebagian lowongan tidak ditampilkan
    warnings.push(
      // Pesan: jumlah lowongan melebihi batas, hanya sebagian ditampilkan, sisanya perlu ditempel lagi
      `Caption memuat ${total} lowongan dari ${blocks.length} perusahaan. Yang ditampilkan ${jobs.length} pertama (sampai perusahaan ke-${lastCompany}). Tempel sisanya sebagai caption terpisah.`,
    )
  }
  // Kembalikan semua lowongan
  return jobs
}

// (Penjelasan tipe) Bekal bagi cadangan AI dan pembaca halaman untuk membangun
// ulang kandidat: teks, konteks dasar, dan nilai-nilai yang sudah ditentukan
// parser aturan. Hanya ada untuk tempelan SATU lowongan (null untuk multi-perusahaan).
/** Konteks parser aturan yang dipakai cadangan AI untuk membangun ulang kandidat. Null untuk tempelan multi-perusahaan. */
interface AiMergeContext {
  rawText: string  // teks mentah
  base: JobBase  // dasar lowongan
  description: string  // deskripsi
  company: string  // perusahaan
  /** Asal nama perusahaan: 'url' atau 'fallback' berarti hanya tebakan dari tautan. */
  companySource: ExtractedCompanySource
  location: string  // lokasi
  locationFound: boolean  // true bila lokasi ditemukan
  applyUrl: string | null  // tautan melamar
  applyEmail: string | null  // email melamar
  whatsappUrl: string | null  // tautan WhatsApp
  urlTruncated: boolean  // tautan terpotong
}

// Hasil internal analisis: `result` (yang dikembalikan ke pemanggil) dan `ai`
// (bekal untuk cadangan AI/halaman, atau null).
interface Analysis {
  result: OffPortalParseResult  // hasil dasar berbasis aturan
  ai: AiMergeContext | null  // konteks untuk penggabungan hasil AI; null bila tidak ada
}

/**
 * Inti parser aturan: mengurai satu tempelan menjadi OffPortalParseResult.
 *
 * @param input Masukan pengguna.
 * @param now   Waktu sekarang (disuntik agar tes deterministik).
 * @returns { result, ai }: hasil yang akan dikembalikan, dan bekal cadangan AI.
 *
 * Langkah:
 * 1. Rapikan teks tempelan (normalizeCopiedPostText) dan potong ke batas.
 * 2. Tentukan jenis sumber dan id kelompok (UUID baru bila tidak diberikan).
 * 3. Kumpulkan tautan dengan urutan prioritas: tautan pengguna, tautan QR,
 *    nilai "apply:" di teks, lalu tautan lain di teks.
 * 4. Pisahkan tautan diterima (publik) dan ditolak (bukan publik).
 * 5. Pisahkan tautan postingan media sosial (hanya sumber) dari kandidat
 *    tautan lamaran.
 * 6. Bila tidak ada teks dan hanya tautan sosial: kembalikan hasil kosong
 *    dengan `needsCaption: true` dan pesan meminta pengguna menempel caption.
 * 7. Pecah menjadi blok perusahaan. Bila multi-perusahaan: jobsFromCompanyBlocks.
 *    Bila satu lowongan: baca perusahaan, lokasi, posisi, email, tautan, lalu
 *    buat satu kandidat per posisi (deskripsi = seluruh teks).
 * 8. Tambahkan peringatan tautan terpotong dan LinkedIn.
 *
 * Efek samping: tidak ada (murni). Kalau diubah: urutan prioritas tautan
 * menentukan tautan mana yang dipilih sebagai tautan lamaran utama.
 */
function analyzeOffPortalPosting(input: OffPortalParseInput, now: Date): Analysis {
  // Salinan halaman web memecah teks di setiap mention dan tautan, dan membawa sisa antarmuka X. Dirapikan sekali di sini supaya
  // semua pembacaan sesudahnya (blok perusahaan, tautan, lokasi, deskripsi, cadangan AI) melihat teks yang sama.
  const rawText = normalizeCopiedPostText(typeof input.rawText === 'string' ? input.rawText.slice(0, MAX_OFF_PORTAL_TEXT_CHARS) : '')
  // Jenis sumber: poster, keterangan, atau tautan (bawaan)
  const sourceType: OffPortalSourceType =
    input.sourceType === 'off_portal_poster' || input.sourceType === 'off_portal_caption'  // jenis poster atau keterangan
      ? input.sourceType  // pakai jenis itu
      : 'off_portal_link'  // selain itu: tautan
  // ID kelompok: dari input atau dibuat baru
  const sourceGroupId = input.sourceGroupId?.trim() || crypto.randomUUID()
  // Dasar yang dipakai semua lowongan hasil
  const base: JobBase = { sourceType, sourceGroupId, now }
  // `lines` = caption yang dipecah per baris (dengan info baris untuk pembaca-pembaca di extract).
  const lines = splitCaptionLines(rawText)

  // Urutan kandidat tautan: tautan yang diisi pengguna, QR, nilai "apply:" di teks, lalu tautan lain di teks. Tautan yang terpotong
  // elipsis hanya masuk sebagai bagian utuhnya dan diurutkan sesudah tautan yang utuh.
  // Pengumpul tautan dari masukan pengguna. Fungsi panah `addInputUrl`: tautan utuh
  // langsung dimasukkan; tautan terpotong elipsis dihitung (`truncatedCount`) dan hanya
  // bagian utuhnya (hasil repairTruncatedUrl) yang dimasukkan, bertanda truncated.
  const inputScan: UrlScan = { urls: [], truncatedCount: 0 }  // penampung tautan dari input langsung
  // Tambahkan satu tautan dari input (tautan sumber atau QR)
  const addInputUrl = (raw: string): void => {
    if (!isTruncatedUrlText(raw)) {  // tautan utuh
      // Simpan apa adanya
      inputScan.urls.push({ url: raw, truncated: false })
      // Selesai
      return
    }
    // Tautan terpotong: hitung dan coba perbaiki
    inputScan.truncatedCount++
    // Coba perbaiki
    const fixed = repairTruncatedUrl(raw)
    // Simpan hasil perbaikan bila berhasil
    if (fixed) inputScan.urls.push({ url: fixed, truncated: true })
  }
  // Masukkan tautan sumber
  if (typeof input.sourceUrl === 'string' && input.sourceUrl.trim()) addInputUrl(input.sourceUrl.trim())
  if (Array.isArray(input.qrUrls)) {  // ada hasil baca QR
    // Telusuri paling banyak 10 tautan QR
    for (const u of input.qrUrls.slice(0, MAX_OFF_PORTAL_QR_URLS)) {
      // Masukkan tautan QR
      if (typeof u === 'string' && u.trim()) addInputUrl(u.trim())
    }
  }
  // mergeUrlScans menggabungkan beberapa hasil pindai dengan urutan sebagai prioritas.
  const urlScan = mergeUrlScans(inputScan, scanApplyKeyUrls(lines), scanTextUrls(rawText))
  // Gabungkan tautan dari input, kata kunci melamar, dan seluruh teks
  // Ada tautan yang terpotong
  const urlTruncated = urlScan.truncatedCount > 0

  // Tautan yang diterima
  const acceptedUrls: string[] = []
  // Tautan yang ditolak
  const rejectedUrls: string[] = []
  // `for (const { url } of ...)`: destructuring langsung mengambil properti `url`
  // dari tiap objek. Tautan publik masuk accepted, sisanya rejected.
  for (const { url } of completeUrlsFirst(urlScan.urls)) {
    if (isPublicHttpUrl(url)) {  // URL web publik
      // Terima
      acceptedUrls.push(url)
    } else {  // bukan URL publik
      // Tolak
      rejectedUrls.push(url)
    }
  }

  // Tautan postingan media sosial hanya sumber. Isinya tidak bisa dibaca server (butuh login) dan bukan tautan lamaran.
  // (Penjelasan) detectSocialPostPlatform mengembalikan nama platform atau null;
  // SOCIAL_POST_PLATFORM_LABELS[platform] memberi label tampil, mis. untuk Instagram.
  const socialPosts: OffPortalSocialPost[] = []
  // Kandidat tautan melamar
  const applyCandidates: string[] = []
  // Telusuri tautan yang diterima
  for (const url of acceptedUrls) {
    // Deteksi platform media sosial
    const platform = detectSocialPostPlatform(url)
    if (platform) socialPosts.push({ url, platform, label: SOCIAL_POST_PLATFORM_LABELS[platform] })  // tautan postingan media sosial: bukan tautan melamar
    else applyCandidates.push(url)  // tautan melamar
  }

  // Daftar peringatan
  const warnings: string[] = []
  // Apakah ada teks
  const hasText = rawText.trim().length > 0

  // Kasus: tidak ada teks sama sekali, hanya tautan sosial, tidak ada tautan lamaran:
  // kembalikan hasil kosong (`jobs: []`, `needsCaption: true`) dan `ai: null`.
  if (!hasText && socialPosts.length > 0 && applyCandidates.length === 0) {
    // Hanya tautan media sosial tanpa caption: minta pengguna menempel caption
    warnings.push(buildSocialCaptionRequiredMessage(socialPosts))
    // Peringatan LinkedIn bila ada
    if (socialPosts.some((p) => p.platform === 'linkedin_post')) warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)
    // Peringatan tautan terpotong
    if (urlTruncated) warnings.push(truncatedUrlSummary(0, 0))
    // Kembalikan hasil tanpa lowongan
    return {
      result: {  // hasil
        sourceGroupId,  // ID kelompok
        sourceType,  // jenis sumber
        acceptedUrls,  // tautan diterima
        rejectedUrls,  // tautan ditolak
        jobs: [],  // tanpa lowongan
        socialPosts,  // tautan media sosial
        needsCaption: true,  // butuh caption
        warnings,  // peringatan
      },
      ai: null,  // tanpa konteks AI
    }
  }
  if (socialPosts.length > 0) {  // ada tautan media sosial bersama teks
    // Platform unik
    const labels = [...new Set(socialPosts.map((p) => p.label))].join(', ')
    // Beri tahu bahwa tautan itu hanya sumber
    warnings.push(`Tautan postingan ${labels} dipakai sebagai sumber saja, bukan tautan lamaran. Tautan lamaran diambil dari isi caption.`)
  }

  // `splitCompanyBlocks` mengembalikan daftar blok bila tempelan berisi beberapa
  // perusahaan bernomor ("1. @akun - ..."), atau null bila hanya satu lowongan.
  const blocks = splitCompanyBlocks(rawText)
  // Lowongan hasil dan penanda
  let jobs: ParsedOffPortalJob[]
  // Tautan melamar utama adalah LinkedIn atau tidak
  let primaryIsLinkedIn = false
  // Konteks untuk penggabungan hasil AI
  let ai: AiMergeContext | null = null

  if (blocks) {  // teks memuat beberapa perusahaan: satu lowongan tiap posisi tiap perusahaan
    // Tempelan multi-perusahaan: tiap blok berdiri sendiri. Cadangan AI tidak dipakai di sini, karena AI bisa salah menempelkan
    // posisi atau tautan ke perusahaan lain, dan kesalahan seperti itu lebih buruk daripada bidang yang ditandai "belum terbaca".
    jobs = jobsFromCompanyBlocks(blocks, base, input.locationHint, warnings)
  } else {  // satu perusahaan
    // Tautan WhatsApp
    const whatsappUrl = applyCandidates.find(isWhatsAppUrl) ?? null
    // Tautan melamar utama
    const primaryApplyUrl = applyCandidates.find((u) => !isWhatsAppUrl(u)) ?? applyCandidates[0] ?? null
    // Email melamar
    const applyEmail = extractApplyEmail(rawText)
    // Nama perusahaan beserta asalnya
    const companyInfo = extractCompanyName(lines, { hint: input.companyHint, applyUrl: primaryApplyUrl })
    // Nama perusahaan
    const company = companyInfo.name
    // Lokasi beserta penanda ditemukan atau tidak
    const locationInfo = extractLocationValue(lines, rawText, input.locationHint)
    // Lokasi
    const location = locationInfo.value
    // Daftar posisi
    const roleTitles = extractRoleTitles(rawText)
    // Catat bila tautan utama LinkedIn
    primaryIsLinkedIn = isLinkedInUrl(primaryApplyUrl)

    // Satu kandidat per judul posisi yang ditemukan. `rawText.trim() || ...`: bila
    // teks kosong (hanya tautan), deskripsi dibuat dari "posisi — perusahaan".
    jobs = roleTitles.map((title) => {
      // Deskripsi: teks asli, atau judul dan perusahaan
      const description = rawText.trim() || `${title} — ${company}`
      // Buat lowongan untuk tiap posisi
      return buildJob(base, {
        title,  // judul posisi
        company,  // perusahaan
        location,  // lokasi
        locationFound: locationInfo.found,  // true bila lokasi ditemukan
        description,  // deskripsi
        applyUrl: primaryApplyUrl,  // tautan melamar
        applyEmail,  // email melamar
        whatsappUrl,  // tautan WhatsApp
        urlTruncated,  // tautan terpotong
      })
    })
    // Simpan bekal untuk cadangan AI dan pembaca halaman (hanya jalur satu lowongan).
    ai = {
      rawText,  // teks mentah
      base,  // dasar lowongan
      description: rawText.trim(),  // deskripsi
      company,  // perusahaan
      companySource: companyInfo.source,  // asal nama perusahaan
      location,  // lokasi
      locationFound: locationInfo.found,  // true bila lokasi ditemukan
      applyUrl: primaryApplyUrl,  // tautan melamar
      applyEmail,  // email melamar
      whatsappUrl,  // tautan WhatsApp
      urlTruncated,  // tautan terpotong
    }
  }

  // Lowongan dengan tautan terpotong
  const truncatedJobs = jobs.filter((j) => j.warnings.includes(TRUNCATED_URL_WARNING)).length
  // Beri ringkasan bila ada tautan terpotong
  if (truncatedJobs > 0 || (urlTruncated && jobs.length === 0)) warnings.push(truncatedUrlSummary(truncatedJobs, jobs.length))

  // LinkedIn yang bukan tautan lamaran utama (mis. postingan LinkedIn sebagai sumber) tetap diberi peringatan sekali di tingkat hasil.
  if (!primaryIsLinkedIn && (acceptedUrls.some((u) => isLinkedInUrl(u)) || socialPosts.some((p) => p.platform === 'linkedin_post'))) {
    // Beri peringatan: LinkedIn harus dilamar manual
    warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)
  }

  // Kembalikan hasil dan konteks
  return {
    result: {  // hasil berbasis aturan
      sourceGroupId,  // ID kelompok
      sourceType,  // jenis sumber
      acceptedUrls,  // tautan diterima
      rejectedUrls,  // tautan ditolak
      jobs,  // lowongan
      socialPosts,  // tautan media sosial
      needsCaption: false,  // tidak perlu caption
      warnings,  // peringatan
    },
    ai,  // konteks AI
  }
}

/**
 * Pintu masuk SINKRON parser aturan: hanya mengembalikan `result` dari
 * analyzeOffPortalPosting. Tidak ada jaringan, AI, atau pembacaan halaman.
 * Dipakai oleh tes dan bagian lain yang tidak memerlukan AI.
 */
export function parseOffPortalPosting(input: OffPortalParseInput, now: Date = new Date()): OffPortalParseResult {
  // Hanya hasil analisis yang dikembalikan; konteks AI dibuang
  return analyzeOffPortalPosting(input, now).result
}

// ───────────────────────────────────────────────────────────── cadangan AI

// Opsi pintu masuk lengkap: `extract` (pemanggil AI; null/kosong = tanpa AI),
// `userId` (untuk batas laju AI), `timeoutMs` (bawaan 15 detik), `log` (penulis
// log), `pageFetch` (pembaca halaman tautan; null/kosong = tidak membaca halaman).
export interface OffPortalAiOptions {
  /** Pemanggil AI. Kosong atau null: hasil aturan dikembalikan tanpa percobaan AI. */
  extract?: OffPortalAiExtractor | null
  userId?: string  // ID pengguna, untuk pencatatan pemakaian AI
  /** Batas total satu pemanggilan AI (ms). Bawaan 15 detik. */
  timeoutMs?: number
  /** Penulis log (satu baris, tanpa isi lowongan). Bawaan: console.warn. */
  log?: (line: string) => void
  /**
   * Pembaca metadata halaman lowongan (UAT-015 a). Dipanggil hanya bila masukan berupa tautan saja atau teks sangat singkat
   * dan judul belum terbaca. Kosong atau null: tidak ada pengambilan halaman. Gagal berarti hasil aturan dipakai apa adanya.
   */
  pageFetch?: JobPageFetcher | null
}

// Peringatan tingkat hasil bila isi lowongan diambil dari halaman tautan.
export const OFF_PORTAL_PAGE_RESULT_WARNING =
  'Sebagian isi lowongan dibaca dari halaman tautan lowongan karena teks yang ditempel hanya berisi tautan. Periksa posisi, perusahaan, dan lokasinya sebelum menyimpan.'  // peringatan bahwa sebagian isi dibaca dari halaman tautan
// Ambang teks tambahan (selain tautan) agar masukan dianggap "tautan saja": 160 karakter.
/** Teks selain tautan paling banyak sepanjang ini dianggap "tautan saja". */
export const PAGE_FETCH_MAX_EXTRA_TEXT_CHARS = 160

// Label bidang yang diisi dari halaman. `as const` mengunci kunci dan nilai
// sebagai literal sehingga `keyof typeof PAGE_FIELD_LABELS` hanya 'title' | 'company' | 'location'.
const PAGE_FIELD_LABELS = { title: 'posisi', company: 'perusahaan', location: 'lokasi' } as const

// Membuang semua URL (`https?://\S+` = http/https sampai spasi berikutnya),
// merapatkan spasi, dan trim: sisa teks selain tautan.
function textWithoutUrls(text: string): string {
  // Buang tautan dan rapikan spasi
  return text.replace(/https?:\/\/\S+/gi, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * (Ringkasan) Membaca halaman tautan lowongan dan memakai metadatanya bila
 * masukan hanya berupa tautan.
 *
 * Syarat (semuanya, bila salah satu gagal fungsi mengembalikan null): ada
 * tautan lamaran; bukan tautan WhatsApp; tautan tidak terpotong; hasil aturan
 * tepat satu kandidat dengan judul placeholder; teks selain tautan tidak lebih
 * dari 160 karakter; bukan LinkedIn atau postingan sosial; dan URL aman
 * dibuka server (isSafePageFetchUrl).
 *
 * Langkah: panggil pageFetch(url) (galatnya ditangkap dan dicatat nama saja);
 * bila ada judul, bangun ulang SATU kandidat dengan judul dari halaman;
 * perusahaan dari halaman hanya menggantikan perusahaan yang placeholder atau
 * tebakan dari URL; lokasi hanya mengisi lokasi yang belum terbaca; deskripsi
 * dari halaman bila ada. Tambah peringatan "Dibaca dari halaman lowongan: ...".
 * Mengembalikan hasil baru atau null (pemanggil memakai hasil aturan).
 */
/**
 * Isi posisi, perusahaan, dan lokasi dari halaman tautan lowongan. Tidak pernah melempar. Mengembalikan null bila tidak
 * perlu (teks sudah cukup, bukan satu lowongan, tautan bukan target aman) atau halaman tidak terbaca.
 */
async function enrichFromPage(
  result: OffPortalParseResult,  // hasil berbasis aturan
  ctx: AiMergeContext,  // konteks hasil analisis
  pageFetch: JobPageFetcher,  // fungsi pengambil halaman
  log: (line: string) => void,  // fungsi pencatat
): Promise<OffPortalParseResult | null> {  // hasil yang diperkaya, atau null bila tidak dipakai
  // Rangkaian penjaga: bila salah satu syarat gagal, kembalikan null (tidak perlu membaca halaman).
  const url = ctx.applyUrl
  if (!url || ctx.whatsappUrl || ctx.urlTruncated) return null  // tidak ada tautan, atau ada WhatsApp atau tautan terpotong: tidak diambil
  if (result.jobs.length !== 1 || result.jobs[0].title !== OFF_PORTAL_TITLE_PLACEHOLDER) return null  // hanya untuk satu lowongan yang judulnya belum terbaca
  if (textWithoutUrls(ctx.rawText).length > PAGE_FETCH_MAX_EXTRA_TEXT_CHARS) return null  // hanya bila teks hampir hanya berisi tautan
  if (isLinkedInUrl(url) || detectSocialPostPlatform(url) || !isSafePageFetchUrl(url)) return null  // LinkedIn, media sosial, atau tautan tidak aman: tidak diambil

  // `let meta: JobPageMetadata | null = null` lalu diisi di dalam try: pola agar
  // galat pembaca halaman tidak merambat keluar.
  let meta: JobPageMetadata | null = null
  try {  // ambil metadata halaman
    // Ambil judul, perusahaan, dan lokasi dari halaman tautan
    meta = await pageFetch(url)
  } catch (e) {  // gagal
    // Catat galat tanpa membuang hasil aturan
    log(`[off-portal-page] gagal (${(e as Error)?.name ?? 'Error'}), memakai parser aturan`)
    // Tidak mengubah apa pun
    return null
  }
  if (!meta || !meta.title) return null  // tidak ada judul di halaman: tidak dipakai

  // `Array<keyof typeof PAGE_FIELD_LABELS>`: daftar nama bidang yang diisi dari halaman,
  // dimulai dari 'title' karena judul pasti dari halaman.
  const fields: Array<keyof typeof PAGE_FIELD_LABELS> = ['title']
  // Perusahaan awal dari hasil aturan
  let company = ctx.company
  // Perusahaan dari halaman hanya dipakai bila perusahaan sekarang masih
  // placeholder atau hanya tebakan dari tautan/cadangan.
  if (meta.company && (ctx.company === OFF_PORTAL_COMPANY_PLACEHOLDER || ctx.companySource === 'url' || ctx.companySource === 'fallback')) {
    // Pakai perusahaan dari halaman
    company = meta.company
    // Catat bidang dari halaman
    fields.push('company')
  }
  // Lokasi awal dari hasil aturan
  let location = ctx.location
  // Penanda lokasi ditemukan
  let locationFound = ctx.locationFound
  if (!locationFound && meta.location) {  // lokasi belum ditemukan dan halaman punya lokasi
    // Pakai lokasi dari halaman
    location = meta.location
    // Tandai ditemukan
    locationFound = true
    // Catat bidang dari halaman
    fields.push('location')
  }
  // Deskripsi: dari halaman, teks pengguna, atau judul dan perusahaan
  const description = meta.description || ctx.description || `${meta.title} — ${company}`
  // Susun ulang lowongan dengan data halaman
  const job = buildJob(ctx.base, {
    title: meta.title,  // judul dari halaman
    company,  // perusahaan
    location,  // lokasi
    locationFound,  // penanda lokasi
    description,  // deskripsi
    applyUrl: ctx.applyUrl,  // tautan melamar
    applyEmail: ctx.applyEmail,  // email melamar
    whatsappUrl: ctx.whatsappUrl,  // tautan WhatsApp
    urlTruncated: ctx.urlTruncated,  // tautan terpotong
    // Beri tahu pengguna bidang mana yang dibaca dari halaman
    extraWarnings: [`Dibaca dari halaman lowongan: ${fields.map((f) => PAGE_FIELD_LABELS[f]).join(', ')}. Periksa sebelum menyimpan.`],
  })
  // Kembalikan hasil dengan satu lowongan yang diperkaya
  return { ...result, jobs: [job], warnings: [...result.warnings, OFF_PORTAL_PAGE_RESULT_WARNING] }
}

// Mencari nilai yang paling sering muncul dalam daftar (nilai null diabaikan).
// Bila seri, nilai yang pertama kali mencapai hitungan tertinggi menang
// (perbandingan `c > bestCount` ketat). Memakai Map sebagai penghitung.
function mostCommon(values: Array<string | null>): string | null {
  // Hitungan kemunculan tiap nilai
  const counts = new Map<string, number>()
  // Hitung tiap nilai yang tidak kosong
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  // Nilai terbanyak
  let best: string | null = null
  // Jumlah kemunculan terbanyak
  let bestCount = 0
  // Cari nilai terbanyak
  for (const [v, c] of counts) {
    if (c > bestCount) {  // lebih banyak dari terbaik sejauh ini
      // Simpan nilai
      best = v
      // Simpan jumlah
      bestCount = c
    }
  }
  // Kembalikan nilai terbanyak, atau null
  return best
}

/**
 * (Ringkasan) Menggabungkan kandidat AI yang sudah divalidasi ke hasil aturan.
 * AI hanya mengisi yang kosong; hasil aturan tidak pernah ditimpa.
 *
 * Dua mode:
 * A) Aturan TIDAK menemukan posisi apa pun: kandidat dibangun dari AI. Perusahaan
 *    dan lokasi dari aturan tetap dipakai bila sudah terbaca; tautan AI
 *    (yang pasti tertulis di teks) didahulukan atas tebakan aturan; email
 *    dari aturan didahulukan atas email AI.
 * B) Aturan menemukan posisi: posisi tidak berubah. Perusahaan placeholder
 *    diisi perusahaan AI paling umum, lokasi yang belum terbaca diisi lokasi
 *    AI paling umum. Kandidat yang tidak berubah dikembalikan apa adanya.
 *
 * Mengembalikan hasil lama bila tidak ada kandidat yang ditandai 'ai'; bila ada,
 * hasil baru plus peringatan OFF_PORTAL_AI_RESULT_WARNING.
 */
/**
 * Gabungkan kandidat AI (sudah divalidasi) ke hasil aturan. AI hanya mengisi yang kosong:
 *   - Aturan tidak menemukan satu pun posisi (kosong atau semua nilai bawaan): kandidat dibangun dari AI. Perusahaan dan lokasi
 *     yang sudah terbaca aturan tetap dipakai; tautan lamaran dari AI (yang tertulis di teks) didahulukan atas tebakan pertama aturan.
 *   - Aturan menemukan posisi: posisi tidak berubah. Hanya perusahaan yang kosong dan lokasi yang belum terbaca diisi dari AI.
 */
function mergeAiCandidates(result: OffPortalParseResult, ctx: AiMergeContext, candidates: OffPortalAiCandidate[]): OffPortalParseResult {
  // Aturan sudah menemukan paling sedikit satu judul
  const rulesHaveTitle = result.jobs.some((j) => j.title !== OFF_PORTAL_TITLE_PLACEHOLDER)
  // Daftar lowongan gabungan
  let jobs: ParsedOffPortalJob[]

  if (!rulesHaveTitle) {  // aturan tidak menemukan judul: lowongan dibentuk dari kandidat AI
    // Satu lowongan untuk tiap kandidat AI
    jobs = candidates.map((c) => {
      // Bidang yang diisi AI
      const aiFields: OffPortalAiField[] = ['title']
      // Perusahaan awal dari aturan
      let company = ctx.company
      if (company === OFF_PORTAL_COMPANY_PLACEHOLDER && c.company) {  // perusahaan belum terbaca dan AI punya perusahaan
        // Pakai perusahaan AI
        company = c.company
        // Catat bidang dari AI
        aiFields.push('company')
      }
      // Lokasi awal dari aturan
      let location = ctx.location
      // Penanda lokasi ditemukan
      let locationFound = ctx.locationFound
      if (!locationFound && c.location) {  // lokasi belum ditemukan dan AI punya lokasi
        // Pakai lokasi AI
        location = c.location
        // Tandai ditemukan
        locationFound = true
        // Catat bidang dari AI
        aiFields.push('location')
      }
      // AI hanya boleh memakai tautan yang tertulis di teks, dan itu bisa tautan terpotong ("...%E2%80%A6"): pakai bagian utuhnya.
      let aiApplyUrl = c.applyUrl
      // Penanda tautan AI terpotong
      let aiUrlTruncated = false
      if (aiApplyUrl && isTruncatedUrlText(aiApplyUrl)) {  // tautan AI terpotong
        // Tandai terpotong
        aiUrlTruncated = true
        // Coba perbaiki
        const fixed = repairTruncatedUrl(aiApplyUrl)
        // (Penjelasan) `&&` berantai: bagian utuh dipakai hanya bila publik, bukan sosial, bukan WhatsApp; selain itu null.
        aiApplyUrl = fixed && isPublicHttpUrl(fixed) && !detectSocialPostPlatform(fixed) && !isWhatsAppUrl(fixed) ? fixed : null
      }
      // Tautan lamaran: dari AI bila ada, kalau tidak dari aturan
      const applyUrl = aiApplyUrl ?? ctx.applyUrl
      if (aiApplyUrl && aiApplyUrl !== ctx.applyUrl) aiFields.push('applyUrl')  // AI memberi tautan yang berbeda
      // Email lamaran: aturan lebih diutamakan
      const applyEmail = ctx.applyEmail ?? c.applyEmail
      if (!ctx.applyEmail && c.applyEmail) aiFields.push('applyEmail')  // AI memberi email baru
      // Susun lowongan dari kandidat AI
      return buildJob(ctx.base, {
        title: c.title,  // judul dari AI
        company,  // perusahaan
        location,  // lokasi
        locationFound,  // penanda lokasi
        description: ctx.description || `${c.title} — ${company}`,  // deskripsi
        applyUrl,  // tautan melamar
        applyEmail,  // email melamar
        whatsappUrl: ctx.whatsappUrl,  // tautan WhatsApp
        extraction: 'ai',  // cara baca: AI
        aiFields,  // bidang yang diisi AI
        urlTruncated: ctx.urlTruncated || aiUrlTruncated,  // tautan terpotong
      })
    })
  } else {  // aturan menemukan judul: AI hanya melengkapi perusahaan dan lokasi
    // Perusahaan yang paling sering disebut kandidat AI
    const aiCompany = mostCommon(candidates.map((c) => c.company))
    // Lokasi yang paling sering disebut kandidat AI
    const aiLocation = mostCommon(candidates.map((c) => c.location))
    // Lengkapi tiap lowongan hasil aturan
    jobs = result.jobs.map((job) => {
      // Bidang yang diisi AI
      const aiFields: OffPortalAiField[] = []
      // Perusahaan awal
      let company = job.company
      if (company === OFF_PORTAL_COMPANY_PLACEHOLDER && aiCompany) {  // perusahaan belum terbaca dan AI punya jawaban
        // Pakai perusahaan AI
        company = aiCompany
        // Catat bidang dari AI
        aiFields.push('company')
      }
      // Lokasi awal
      let location = job.location
      // Penanda lokasi ditemukan
      let locationFound = !job.unreadFields.includes('location')
      if (!locationFound && aiLocation) {  // lokasi belum ditemukan dan AI punya jawaban
        // Pakai lokasi AI
        location = aiLocation
        // Tandai ditemukan
        locationFound = true
        // Catat bidang dari AI
        aiFields.push('location')
      }
      if (aiFields.length === 0) return job  // tidak ada yang dilengkapi: lowongan tidak diubah
      // Susun ulang lowongan dengan data AI
      return buildJob(ctx.base, {
        title: job.title,  // judul dari aturan
        company,  // perusahaan
        location,  // lokasi
        locationFound,  // penanda lokasi
        description: job.description,  // deskripsi
        applyUrl: job.applyUrl,  // tautan melamar
        applyEmail: job.applyEmail,  // email melamar
        whatsappUrl: job.whatsappUrl,  // tautan WhatsApp
        extraction: 'ai',  // cara baca: AI
        aiFields,  // bidang yang diisi AI
        urlTruncated: ctx.urlTruncated,  // tautan terpotong
      })
    })
  }

  // Bila tidak ada lowongan yang diisi AI, kembalikan hasil aturan
  if (!jobs.some((j) => j.extraction === 'ai')) return result
  // Gabungkan hasil dan tambahkan peringatan AI
  return { ...result, jobs, warnings: [...result.warnings, OFF_PORTAL_AI_RESULT_WARNING] }
}

/**
 * (Ringkasan langkah) Pintu masuk lengkap parser off-portal.
 *
 * @param input Masukan pengguna.
 * @param now   Waktu sekarang (bawaan: new Date()).
 * @param ai    Opsi: extract, userId, timeoutMs, log, pageFetch.
 * @returns Promise<OffPortalParseResult>; tidak pernah ditolak karena AI/halaman.
 *
 * Langkah:
 * 1. Jalankan parser aturan (analyzeOffPortalPosting).
 * 2. Bila ada bekal (`ctx`, satu lowongan) dan pembaca halaman: coba
 *    enrichFromPage; bila berhasil, kembalikan hasilnya (AI tidak dipanggil).
 * 3. Bila tidak ada extractor AI atau bekal: kembalikan hasil aturan.
 * 4. Hitung alasan kegagalan aturan (offPortalAiTriggers). Kosong: kembalikan hasil aturan.
 * 5. Panggil extractor AI dengan batas waktu; hasil null/rusak/tidak ada
 *    kandidat sah: hasil aturan. Bila ada kandidat sah: mergeAiCandidates.
 * 6. Galat apa pun ditangkap: hanya NAMA galat dicatat (bukan pesan), hasil aturan dikembalikan.
 *
 * Efek samping: bisa memanggil jaringan (halaman tautan, penyedia model) dan menulis log.
 * Kalau diubah: urutan "halaman dulu, AI kemudian" menentukan mana yang menang
 * untuk masukan berupa tautan saja.
 */
/**
 * Parser aturan, lalu cadangan AI bila aturan gagal membaca lowongan yang jelas ada di teks (lihat `offPortalAiTriggers`).
 * Tidak pernah melempar karena AI: batas laju, kunci habis, JSON rusak, jawaban tidak sah, atau lewat 15 detik semuanya
 * mengembalikan hasil aturan apa adanya. Hasil aturan yang sudah lengkap tidak memanggil AI dan tidak ditimpa.
 */
export async function parseOffPortalPostingWithAi(
  input: OffPortalParseInput,  // teks dari pengguna
  now: Date = new Date(),  // waktu pemrosesan
  ai: OffPortalAiOptions = {},  // opsi AI dan pengambil halaman
): Promise<OffPortalParseResult> {  // hasil penguraian
  // Analisis berbasis aturan lebih dulu
  const { result, ai: ctx } = analyzeOffPortalPosting(input, now)
  // Baris di atas: `const { result, ai: ctx } = ...` adalah destructuring dengan
  // penggantian nama (properti `ai` ditampung di variabel `ctx` karena nama `ai`
  // sudah dipakai parameter). Baris `if` berikut: jalur pembaca halaman hanya
  // dicoba bila ada bekal satu-lowongan (`ctx`) dan pembaca halaman terpasang.
  if (ctx && ai.pageFetch) {
    // Jalur halaman tautan (UAT-015). `.catch(() => null)` menjamin tidak ada galat yang lolos.
    // STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/off-portal-extract.test.ts) | E2E BELUM
    const enriched = await enrichFromPage(result, ctx, ai.pageFetch, ai.log ?? ((line) => console.warn(line))).catch(() => null)
    if (enriched) return enriched  // halaman berhasil dibaca: pakai hasilnya
  }
  // Tanpa fungsi AI atau konteks: kembalikan hasil aturan
  if (!ai.extract || !ctx) return result
  // Alasan AI perlu dipanggil
  const reasons = offPortalAiTriggers(result.jobs, ctx.rawText)
  // Tidak ada alasan: tidak memanggil AI
  if (reasons.length === 0) return result

  try {  // panggil AI dengan batas waktu
    // `ai.extract!` = non-null assertion TypeScript ("pasti tidak null di sini",
    // sudah dicek di atas). `Promise.resolve().then(...)` membungkus pemanggilan
    // sehingga galat sinkron dari extractor menjadi penolakan Promise yang sama,
    // lalu withOffPortalAiTimeout menolak bila lewat batas waktu.
    const raw = await withOffPortalAiTimeout(
      Promise.resolve().then(() => ai.extract!({ rawText: ctx.rawText, userId: ai.userId, reasons })),  // panggil fungsi ekstraksi AI dengan teks, ID pengguna, dan alasan
      ai.timeoutMs ?? OFF_PORTAL_AI_TIMEOUT_MS,  // batas waktu panggilan AI
    )
    // AI tidak menjawab: pakai hasil aturan
    if (raw === null || raw === undefined) return result
    // Rapikan keluaran AI menjadi kandidat yang aman
    const candidates = normalizeOffPortalAiOutput(raw, ctx.rawText)
    // Tidak ada kandidat: pakai hasil aturan
    if (candidates.length === 0) return result
    // Gabungkan kandidat AI dengan hasil aturan
    return mergeAiCandidates(result, ctx, candidates)
  } catch (e) {  // AI gagal atau waktu habis
    // Pesan galat bisa memuat potongan isi permintaan; hanya nama galatnya yang dicatat.
    // Pesan galat tanpa isi teks
    const line = `[off-portal-ai] gagal (${(e as Error)?.name ?? 'Error'}), memakai parser aturan`
    if (ai.log) ai.log(line)  // ada pencatat khusus
    else console.warn(line)  // pencatat bawaan
    // Hasil aturan tetap dipakai
    return result
  }
}

// Re-export tiga konstanta placeholder dari off-portal-extract.ts supaya
// pemanggil cukup mengimpor dari file ini.
export { OFF_PORTAL_COMPANY_PLACEHOLDER, OFF_PORTAL_LOCATION_DEFAULT, OFF_PORTAL_TITLE_PLACEHOLDER }
