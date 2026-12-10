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
  SOCIAL_POST_PLATFORM_LABELS,
  classifyJobChannel,
  detectSocialPostPlatform,
  extractApplyEmail,
  isLinkedInUrl,
  isPublicHttpUrl,
  type ChannelClassification,
  type SocialPostPlatform,
} from './apply-channel.js'
// Penilai risiko lowongan (indikasi penipuan); mengembalikan JobSafetyReport.
import { assessJobSafety, type JobSafetyReport } from './job-safety.service.js'
// Dari off-portal-extract.ts (pembaca teks berbasis aturan): batas jumlah,
// placeholder bawaan, pembaca tautan/perusahaan/lokasi/posisi, pemecah
// caption jadi baris dan blok perusahaan, serta perbaikan tautan terpotong.
// Tipe-tipenya (CaptionLine, CompanyBlock, UrlScan, ...) hanya untuk kompilasi.
import {
  MAX_OFF_PORTAL_CANDIDATES,
  MAX_OFF_PORTAL_ROLES,
  OFF_PORTAL_COMPANY_PLACEHOLDER,
  OFF_PORTAL_LOCATION_DEFAULT,
  OFF_PORTAL_TITLE_PLACEHOLDER,
  completeUrlsFirst,
  extractBlockCompany,
  extractCompanyName,
  extractLocationValue,
  extractRoleTitles,
  isTruncatedUrlText,
  maskTruncatedUrls,
  mergeUrlScans,
  normalizeCopiedPostText,
  repairTruncatedUrl,
  scanApplyKeyUrls,
  scanTextUrls,
  splitCaptionLines,
  splitCompanyBlocks,
  type CaptionLine,
  type CompanyBlock,
  type ExtractedCompanySource,
  type UrlScan,
} from './off-portal-extract.js'
// Dari cadangan AI: batas waktu, validasi jawaban model, penentu kapan AI
// dipanggil, pagar waktu, dan tipe kandidat/extractor.
import {
  OFF_PORTAL_AI_TIMEOUT_MS,
  normalizeOffPortalAiOutput,
  offPortalAiTriggers,
  withOffPortalAiTimeout,
  type OffPortalAiCandidate,
  type OffPortalAiExtractor,
} from './off-portal-ai.service.js'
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
  rawText?: string
  sourceUrl?: string
  sourceType?: OffPortalSourceType
  qrUrls?: string[]
  companyHint?: string
  locationHint?: string
  sourceGroupId?: string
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
  title: string
  company: string
  location: string
  description: string
  sourceType: OffPortalSourceType
  sourceGroupId: string
  publicationFingerprint: string
  applyUrl: string | null
  applyEmail: string | null
  whatsappUrl: string | null
  formProvider: 'google_forms' | 'typeform' | 'tally' | 'airtable' | null
  channel: ChannelClassification
  safety: JobSafetyReport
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
  url: string
  platform: SocialPostPlatform
  label: string
}

// Hasil parsing untuk satu tempelan: kandidat, URL yang diterima/ditolak,
// tautan sosial, penanda perlu-caption, dan peringatan tingkat hasil.
export interface OffPortalParseResult {
  sourceGroupId: string
  sourceType: OffPortalSourceType
  acceptedUrls: string[]
  rejectedUrls: string[]
  jobs: ParsedOffPortalJob[]
  /** Tautan postingan media sosial yang ditemukan. Bukan tautan lamaran, hanya sumber. */
  socialPosts: OffPortalSocialPost[]
  /** true bila hanya ada tautan postingan sosial tanpa teks: pengguna harus menempel caption. */
  needsCaption: boolean
  warnings: string[]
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
  'Lowongan LinkedIn wajib dilamar manual di LinkedIn. Applify tidak mengisi atau mengirim lamaran di LinkedIn, jadi simpan lowongannya lalu lamar sendiri lewat tautannya.'

// Pesan peringatan per kandidat bila tautan di caption terpotong ("…").
export const TRUNCATED_URL_WARNING = 'Tautan di caption terpotong; buka postingan asli untuk tautan lengkap.'

/**
 * Membuat kalimat ringkasan tautan terpotong untuk tingkat hasil.
 * Bila hanya sebagian lowongan yang terkena, ditambahkan "pada X dari Y lowongan".
 * Parameter: truncatedJobs (jumlah kandidat terkena), totalJobs (jumlah kandidat).
 */
/** Ringkasan di tingkat hasil. Bila semua lowongan terkena, jumlahnya tidak disebut supaya tetap benar setelah cadangan AI mengubah jumlah kandidat. */
export function truncatedUrlSummary(truncatedJobs: number, totalJobs: number): string {
  const scope = truncatedJobs < totalJobs ? ` pada ${truncatedJobs} dari ${totalJobs} lowongan` : ''
  return `Ada tautan di caption yang terpotong${scope}. Applify hanya menyimpan bagian tautan yang masih utuh, atau tidak menyimpan tautan bila tidak ada yang utuh. Buka postingan asli untuk tautan lengkap.`
}

// Label bahasa Indonesia untuk tiap bidang yang diisi AI (dipakai di pesan peringatan).
// `Record<OffPortalAiField, string>` memaksa SEMUA nilai OffPortalAiField punya label.
const AI_FIELD_LABELS: Record<OffPortalAiField, string> = {
  title: 'posisi',
  company: 'perusahaan',
  location: 'lokasi',
  applyUrl: 'tautan lamaran',
  applyEmail: 'email lamaran',
}

// Peringatan tingkat hasil bila ada kandidat yang diisi AI.
export const OFF_PORTAL_AI_RESULT_WARNING =
  'Sebagian isi lowongan dibaca dengan bantuan AI karena aturan sederhana tidak menemukannya. Periksa posisi, perusahaan, dan lokasinya sebelum menyimpan.'

// Peringatan per kandidat: menyebut bidang apa saja yang dibaca AI.
function aiJobWarning(fields: readonly OffPortalAiField[]): string {
  return `Dibaca dengan bantuan AI karena aturan sederhana tidak menemukannya: ${fields.map((f) => AI_FIELD_LABELS[f]).join(', ')}. Periksa sebelum menyimpan.`
}

// Pesan bila hanya tautan postingan sosial yang ditempel tanpa caption. Memakai
// Set untuk menghilangkan label kembar ("[...new Set(...)]" = daftar unik).
export function buildSocialCaptionRequiredMessage(posts: OffPortalSocialPost[]): string {
  const labels = [...new Set(posts.map((p) => p.label))].join(', ')
  return `Tautan postingan ${labels} tidak bisa dibaca otomatis karena platform itu meminta login. Buka postingannya, salin caption lengkapnya, lalu tempel di kolom caption. Tautan postingan bukan tautan lamaran, jadi tidak dipakai untuk melamar.`
}

// Host WhatsApp yang dianggap kontak WhatsApp (bukan tautan formulir lamaran).
const WHATSAPP_HOSTS = new Set(['wa.me', 'api.whatsapp.com', 'chat.whatsapp.com'])

// Mengenali penyedia formulir dari host tautan: Google Forms, Typeform, Tally,
// Airtable. Mengembalikan null bila bukan salah satunya atau URL tidak valid.
// Catatan: `.replace(/^www\./, '')` membuang awalan "www." sebelum membandingkan host.
function detectFormProvider(rawUrl: string | null): ParsedOffPortalJob['formProvider'] {
  if (!rawUrl) return null
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (host === 'forms.gle' || (host === 'docs.google.com' && u.pathname.includes('/forms/'))) return 'google_forms'
    if (host === 'typeform.com' || host.endsWith('.typeform.com')) return 'typeform'
    if (host === 'tally.so') return 'tally'
    if (host === 'airtable.com' || host.endsWith('.airtable.com')) return 'airtable'
    return null
  } catch {
    return null
  }
}

// Apakah tautan adalah tautan WhatsApp. Catatan: apply-channel.ts juga punya
// fungsi bernama isWhatsAppUrl dengan cara pencocokan sedikit berbeda (mencakup
// subdomain); file ini memakai versi lokalnya sendiri.
function isWhatsAppUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '')
    return WHATSAPP_HOSTS.has(host)
  } catch {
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
  title: string
  company: string
  applyUrl: string | null
  applyEmail: string | null
  description: string
}): string {
  // Fungsi bantu lokal: `String(s ?? '')` mengubah null/undefined jadi '' lalu
  // dinormalisasi; dipakai untuk setiap bagian.
  const norm = (s: string | null | undefined) =>
    String(s ?? '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
  const payload = [
    norm(parts.title),
    norm(parts.company),
    norm(parts.applyUrl),
    norm(parts.applyEmail),
    norm(parts.description).slice(0, 400),
  ].join('|')
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex')
}

// Konteks dasar yang sama untuk semua kandidat dari satu tempelan: jenis sumber,
// id kelompok sumber, dan waktu sekarang.
interface JobBase {
  sourceType: OffPortalSourceType
  sourceGroupId: string
  now: Date
}

// "Spesifikasi" satu kandidat: bidang-bidang yang sudah ditentukan (oleh aturan,
// halaman, atau AI) yang akan dirakit buildJob menjadi ParsedOffPortalJob.
interface JobSpec {
  title: string
  company: string
  location: string
  locationFound: boolean
  description: string
  applyUrl: string | null
  applyEmail: string | null
  whatsappUrl: string | null
  extraction?: OffPortalExtraction
  aiFields?: OffPortalAiField[]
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
  const channel = classifyJobChannel({
    platform_source: base.sourceType,
    external_url: s.applyUrl,
    apply_email: s.applyEmail,
    // Tautan ATS yang terpotong di deskripsi tidak boleh menjadi tautan lamaran hasil klasifikasi.
    description: maskTruncatedUrls(s.description),
  })
  const safety = assessJobSafety(
    {
      title: s.title,
      company: s.company,
      description: s.description,
      external_url: s.applyUrl,
      apply_email: s.applyEmail,
      posted_at: base.now.toISOString(),
    },
    base.now,
  )
  const unreadFields: OffPortalUnreadField[] = []
  if (s.title === OFF_PORTAL_TITLE_PLACEHOLDER) unreadFields.push('title')
  if (s.company === OFF_PORTAL_COMPANY_PLACEHOLDER) unreadFields.push('company')
  if (!s.locationFound) unreadFields.push('location')
  const aiFields = s.aiFields ?? []
  const warnings: string[] = []
  if (isLinkedInUrl(s.applyUrl)) warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)
  if (s.urlTruncated) warnings.push(TRUNCATED_URL_WARNING)
  if (aiFields.length > 0) warnings.push(aiJobWarning(aiFields))
  if (s.extraWarnings) warnings.push(...s.extraWarnings)
  return {
    title: s.title,
    company: s.company,
    location: s.location,
    description: s.description,
    sourceType: base.sourceType,
    sourceGroupId: base.sourceGroupId,
    publicationFingerprint: buildPublicationFingerprint({
      title: s.title,
      company: s.company,
      applyUrl: s.applyUrl,
      applyEmail: s.applyEmail,
      description: s.description,
    }),
    applyUrl: s.applyUrl,
    applyEmail: s.applyEmail,
    whatsappUrl: s.whatsappUrl,
    formProvider: detectFormProvider(s.applyUrl),
    channel,
    safety,
    unreadFields,
    warnings,
    extraction: s.extraction ?? 'rules',
    aiFields,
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
  const scan = mergeUrlScans(scanApplyKeyUrls(lines), scanTextUrls(blockText))
  const urls = completeUrlsFirst(scan.urls).filter((t) => isPublicHttpUrl(t.url) && !detectSocialPostPlatform(t.url))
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
  const hint = locationHint?.trim() ? locationHint.trim().slice(0, 120) : ''
  const jobs: ParsedOffPortalJob[] = []
  let total = 0
  let lastCompany = 0
  // `forEach((block, index) => ...)`: iterasi tiap blok perusahaan; `index`
  // dipakai menghitung "perusahaan ke-N" pada peringatan batas.
  blocks.forEach((block, index) => {
    const lines = splitCaptionLines(block.text)
    const scan = blockApplyScan(lines, block.text)
    const urls = scan.urls.map((t) => t.url)
    const whatsappUrl = urls.find(isWhatsAppUrl) ?? null
    // Tautan lamaran = tautan pertama yang BUKAN WhatsApp; bila tidak ada,
    // tautan pertama apa pun; bila tidak ada, null. `?? ` berantai memilih
    // nilai pertama yang tidak null.
    const applyUrl = urls.find((u) => !isWhatsAppUrl(u)) ?? urls[0] ?? null
    const applyEmail = extractApplyEmail(block.text)
    const company = extractBlockCompany(lines, applyUrl).name
    const loc = extractLocationValue(lines, block.text)
    // Lokasi dari blok bila ditemukan; bila tidak, pakai petunjuk lokasi dari
    // pengguna (hint); bila tidak ada keduanya, nilai bawaan dari extract.
    const location = loc.found || !hint ? loc.value : hint
    const titles = extractRoleTitles(block.text, MAX_OFF_PORTAL_CANDIDATES)
    total += titles.length
    // Satu kandidat per posisi di blok, sampai batas 50 total.
    for (const title of titles) {
      if (jobs.length >= MAX_OFF_PORTAL_CANDIDATES) break
      jobs.push(
        buildJob(base, {
          title,
          company,
          location,
          locationFound: loc.found || Boolean(hint),
          description: block.text,
          applyUrl,
          applyEmail,
          whatsappUrl,
          urlTruncated: scan.truncatedCount > 0,
        }),
      )
      lastCompany = index + 1
    }
  })
  // Bila jumlah posisi yang ditemukan melebihi yang ditampilkan, beri tahu pengguna.
  if (total > jobs.length) {
    warnings.push(
      `Caption memuat ${total} lowongan dari ${blocks.length} perusahaan. Yang ditampilkan ${jobs.length} pertama (sampai perusahaan ke-${lastCompany}). Tempel sisanya sebagai caption terpisah.`,
    )
  }
  return jobs
}

// (Penjelasan tipe) Bekal bagi cadangan AI dan pembaca halaman untuk membangun
// ulang kandidat: teks, konteks dasar, dan nilai-nilai yang sudah ditentukan
// parser aturan. Hanya ada untuk tempelan SATU lowongan (null untuk multi-perusahaan).
/** Konteks parser aturan yang dipakai cadangan AI untuk membangun ulang kandidat. Null untuk tempelan multi-perusahaan. */
interface AiMergeContext {
  rawText: string
  base: JobBase
  description: string
  company: string
  /** Asal nama perusahaan: 'url' atau 'fallback' berarti hanya tebakan dari tautan. */
  companySource: ExtractedCompanySource
  location: string
  locationFound: boolean
  applyUrl: string | null
  applyEmail: string | null
  whatsappUrl: string | null
  urlTruncated: boolean
}

// Hasil internal analisis: `result` (yang dikembalikan ke pemanggil) dan `ai`
// (bekal untuk cadangan AI/halaman, atau null).
interface Analysis {
  result: OffPortalParseResult
  ai: AiMergeContext | null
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
  const sourceType: OffPortalSourceType =
    input.sourceType === 'off_portal_poster' || input.sourceType === 'off_portal_caption'
      ? input.sourceType
      : 'off_portal_link'
  const sourceGroupId = input.sourceGroupId?.trim() || crypto.randomUUID()
  const base: JobBase = { sourceType, sourceGroupId, now }
  // `lines` = caption yang dipecah per baris (dengan info baris untuk pembaca-pembaca di extract).
  const lines = splitCaptionLines(rawText)

  // Urutan kandidat tautan: tautan yang diisi pengguna, QR, nilai "apply:" di teks, lalu tautan lain di teks. Tautan yang terpotong
  // elipsis hanya masuk sebagai bagian utuhnya dan diurutkan sesudah tautan yang utuh.
  // Pengumpul tautan dari masukan pengguna. Fungsi panah `addInputUrl`: tautan utuh
  // langsung dimasukkan; tautan terpotong elipsis dihitung (`truncatedCount`) dan hanya
  // bagian utuhnya (hasil repairTruncatedUrl) yang dimasukkan, bertanda truncated.
  const inputScan: UrlScan = { urls: [], truncatedCount: 0 }
  const addInputUrl = (raw: string): void => {
    if (!isTruncatedUrlText(raw)) {
      inputScan.urls.push({ url: raw, truncated: false })
      return
    }
    inputScan.truncatedCount++
    const fixed = repairTruncatedUrl(raw)
    if (fixed) inputScan.urls.push({ url: fixed, truncated: true })
  }
  if (typeof input.sourceUrl === 'string' && input.sourceUrl.trim()) addInputUrl(input.sourceUrl.trim())
  if (Array.isArray(input.qrUrls)) {
    for (const u of input.qrUrls.slice(0, MAX_OFF_PORTAL_QR_URLS)) {
      if (typeof u === 'string' && u.trim()) addInputUrl(u.trim())
    }
  }
  // mergeUrlScans menggabungkan beberapa hasil pindai dengan urutan sebagai prioritas.
  const urlScan = mergeUrlScans(inputScan, scanApplyKeyUrls(lines), scanTextUrls(rawText))
  const urlTruncated = urlScan.truncatedCount > 0

  const acceptedUrls: string[] = []
  const rejectedUrls: string[] = []
  // `for (const { url } of ...)`: destructuring langsung mengambil properti `url`
  // dari tiap objek. Tautan publik masuk accepted, sisanya rejected.
  for (const { url } of completeUrlsFirst(urlScan.urls)) {
    if (isPublicHttpUrl(url)) {
      acceptedUrls.push(url)
    } else {
      rejectedUrls.push(url)
    }
  }

  // Tautan postingan media sosial hanya sumber. Isinya tidak bisa dibaca server (butuh login) dan bukan tautan lamaran.
  // (Penjelasan) detectSocialPostPlatform mengembalikan nama platform atau null;
  // SOCIAL_POST_PLATFORM_LABELS[platform] memberi label tampil, mis. untuk Instagram.
  const socialPosts: OffPortalSocialPost[] = []
  const applyCandidates: string[] = []
  for (const url of acceptedUrls) {
    const platform = detectSocialPostPlatform(url)
    if (platform) socialPosts.push({ url, platform, label: SOCIAL_POST_PLATFORM_LABELS[platform] })
    else applyCandidates.push(url)
  }

  const warnings: string[] = []
  const hasText = rawText.trim().length > 0

  // Kasus: tidak ada teks sama sekali, hanya tautan sosial, tidak ada tautan lamaran:
  // kembalikan hasil kosong (`jobs: []`, `needsCaption: true`) dan `ai: null`.
  if (!hasText && socialPosts.length > 0 && applyCandidates.length === 0) {
    warnings.push(buildSocialCaptionRequiredMessage(socialPosts))
    if (socialPosts.some((p) => p.platform === 'linkedin_post')) warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)
    if (urlTruncated) warnings.push(truncatedUrlSummary(0, 0))
    return {
      result: {
        sourceGroupId,
        sourceType,
        acceptedUrls,
        rejectedUrls,
        jobs: [],
        socialPosts,
        needsCaption: true,
        warnings,
      },
      ai: null,
    }
  }
  if (socialPosts.length > 0) {
    const labels = [...new Set(socialPosts.map((p) => p.label))].join(', ')
    warnings.push(`Tautan postingan ${labels} dipakai sebagai sumber saja, bukan tautan lamaran. Tautan lamaran diambil dari isi caption.`)
  }

  // `splitCompanyBlocks` mengembalikan daftar blok bila tempelan berisi beberapa
  // perusahaan bernomor ("1. @akun - ..."), atau null bila hanya satu lowongan.
  const blocks = splitCompanyBlocks(rawText)
  let jobs: ParsedOffPortalJob[]
  let primaryIsLinkedIn = false
  let ai: AiMergeContext | null = null

  if (blocks) {
    // Tempelan multi-perusahaan: tiap blok berdiri sendiri. Cadangan AI tidak dipakai di sini, karena AI bisa salah menempelkan
    // posisi atau tautan ke perusahaan lain, dan kesalahan seperti itu lebih buruk daripada bidang yang ditandai "belum terbaca".
    jobs = jobsFromCompanyBlocks(blocks, base, input.locationHint, warnings)
  } else {
    const whatsappUrl = applyCandidates.find(isWhatsAppUrl) ?? null
    const primaryApplyUrl = applyCandidates.find((u) => !isWhatsAppUrl(u)) ?? applyCandidates[0] ?? null
    const applyEmail = extractApplyEmail(rawText)
    const companyInfo = extractCompanyName(lines, { hint: input.companyHint, applyUrl: primaryApplyUrl })
    const company = companyInfo.name
    const locationInfo = extractLocationValue(lines, rawText, input.locationHint)
    const location = locationInfo.value
    const roleTitles = extractRoleTitles(rawText)
    primaryIsLinkedIn = isLinkedInUrl(primaryApplyUrl)

    // Satu kandidat per judul posisi yang ditemukan. `rawText.trim() || ...`: bila
    // teks kosong (hanya tautan), deskripsi dibuat dari "posisi — perusahaan".
    jobs = roleTitles.map((title) => {
      const description = rawText.trim() || `${title} — ${company}`
      return buildJob(base, {
        title,
        company,
        location,
        locationFound: locationInfo.found,
        description,
        applyUrl: primaryApplyUrl,
        applyEmail,
        whatsappUrl,
        urlTruncated,
      })
    })
    // Simpan bekal untuk cadangan AI dan pembaca halaman (hanya jalur satu lowongan).
    ai = {
      rawText,
      base,
      description: rawText.trim(),
      company,
      companySource: companyInfo.source,
      location,
      locationFound: locationInfo.found,
      applyUrl: primaryApplyUrl,
      applyEmail,
      whatsappUrl,
      urlTruncated,
    }
  }

  const truncatedJobs = jobs.filter((j) => j.warnings.includes(TRUNCATED_URL_WARNING)).length
  if (truncatedJobs > 0 || (urlTruncated && jobs.length === 0)) warnings.push(truncatedUrlSummary(truncatedJobs, jobs.length))

  // LinkedIn yang bukan tautan lamaran utama (mis. postingan LinkedIn sebagai sumber) tetap diberi peringatan sekali di tingkat hasil.
  if (!primaryIsLinkedIn && (acceptedUrls.some((u) => isLinkedInUrl(u)) || socialPosts.some((p) => p.platform === 'linkedin_post'))) {
    warnings.push(LINKEDIN_MANUAL_APPLY_WARNING)
  }

  return {
    result: {
      sourceGroupId,
      sourceType,
      acceptedUrls,
      rejectedUrls,
      jobs,
      socialPosts,
      needsCaption: false,
      warnings,
    },
    ai,
  }
}

/**
 * Pintu masuk SINKRON parser aturan: hanya mengembalikan `result` dari
 * analyzeOffPortalPosting. Tidak ada jaringan, AI, atau pembacaan halaman.
 * Dipakai oleh tes dan bagian lain yang tidak memerlukan AI.
 */
export function parseOffPortalPosting(input: OffPortalParseInput, now: Date = new Date()): OffPortalParseResult {
  return analyzeOffPortalPosting(input, now).result
}

// ───────────────────────────────────────────────────────────── cadangan AI

// Opsi pintu masuk lengkap: `extract` (pemanggil AI; null/kosong = tanpa AI),
// `userId` (untuk batas laju AI), `timeoutMs` (bawaan 15 detik), `log` (penulis
// log), `pageFetch` (pembaca halaman tautan; null/kosong = tidak membaca halaman).
export interface OffPortalAiOptions {
  /** Pemanggil AI. Kosong atau null: hasil aturan dikembalikan tanpa percobaan AI. */
  extract?: OffPortalAiExtractor | null
  userId?: string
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
  'Sebagian isi lowongan dibaca dari halaman tautan lowongan karena teks yang ditempel hanya berisi tautan. Periksa posisi, perusahaan, dan lokasinya sebelum menyimpan.'
// Ambang teks tambahan (selain tautan) agar masukan dianggap "tautan saja": 160 karakter.
/** Teks selain tautan paling banyak sepanjang ini dianggap "tautan saja". */
export const PAGE_FETCH_MAX_EXTRA_TEXT_CHARS = 160

// Label bidang yang diisi dari halaman. `as const` mengunci kunci dan nilai
// sebagai literal sehingga `keyof typeof PAGE_FIELD_LABELS` hanya 'title' | 'company' | 'location'.
const PAGE_FIELD_LABELS = { title: 'posisi', company: 'perusahaan', location: 'lokasi' } as const

// Membuang semua URL (`https?://\S+` = http/https sampai spasi berikutnya),
// merapatkan spasi, dan trim: sisa teks selain tautan.
function textWithoutUrls(text: string): string {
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
  result: OffPortalParseResult,
  ctx: AiMergeContext,
  pageFetch: JobPageFetcher,
  log: (line: string) => void,
): Promise<OffPortalParseResult | null> {
  // Rangkaian penjaga: bila salah satu syarat gagal, kembalikan null (tidak perlu membaca halaman).
  const url = ctx.applyUrl
  if (!url || ctx.whatsappUrl || ctx.urlTruncated) return null
  if (result.jobs.length !== 1 || result.jobs[0].title !== OFF_PORTAL_TITLE_PLACEHOLDER) return null
  if (textWithoutUrls(ctx.rawText).length > PAGE_FETCH_MAX_EXTRA_TEXT_CHARS) return null
  if (isLinkedInUrl(url) || detectSocialPostPlatform(url) || !isSafePageFetchUrl(url)) return null

  // `let meta: JobPageMetadata | null = null` lalu diisi di dalam try: pola agar
  // galat pembaca halaman tidak merambat keluar.
  let meta: JobPageMetadata | null = null
  try {
    meta = await pageFetch(url)
  } catch (e) {
    log(`[off-portal-page] gagal (${(e as Error)?.name ?? 'Error'}), memakai parser aturan`)
    return null
  }
  if (!meta || !meta.title) return null

  // `Array<keyof typeof PAGE_FIELD_LABELS>`: daftar nama bidang yang diisi dari halaman,
  // dimulai dari 'title' karena judul pasti dari halaman.
  const fields: Array<keyof typeof PAGE_FIELD_LABELS> = ['title']
  let company = ctx.company
  // Perusahaan dari halaman hanya dipakai bila perusahaan sekarang masih
  // placeholder atau hanya tebakan dari tautan/cadangan.
  if (meta.company && (ctx.company === OFF_PORTAL_COMPANY_PLACEHOLDER || ctx.companySource === 'url' || ctx.companySource === 'fallback')) {
    company = meta.company
    fields.push('company')
  }
  let location = ctx.location
  let locationFound = ctx.locationFound
  if (!locationFound && meta.location) {
    location = meta.location
    locationFound = true
    fields.push('location')
  }
  const description = meta.description || ctx.description || `${meta.title} — ${company}`
  const job = buildJob(ctx.base, {
    title: meta.title,
    company,
    location,
    locationFound,
    description,
    applyUrl: ctx.applyUrl,
    applyEmail: ctx.applyEmail,
    whatsappUrl: ctx.whatsappUrl,
    urlTruncated: ctx.urlTruncated,
    extraWarnings: [`Dibaca dari halaman lowongan: ${fields.map((f) => PAGE_FIELD_LABELS[f]).join(', ')}. Periksa sebelum menyimpan.`],
  })
  return { ...result, jobs: [job], warnings: [...result.warnings, OFF_PORTAL_PAGE_RESULT_WARNING] }
}

// Mencari nilai yang paling sering muncul dalam daftar (nilai null diabaikan).
// Bila seri, nilai yang pertama kali mencapai hitungan tertinggi menang
// (perbandingan `c > bestCount` ketat). Memakai Map sebagai penghitung.
function mostCommon(values: Array<string | null>): string | null {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: string | null = null
  let bestCount = 0
  for (const [v, c] of counts) {
    if (c > bestCount) {
      best = v
      bestCount = c
    }
  }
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
  const rulesHaveTitle = result.jobs.some((j) => j.title !== OFF_PORTAL_TITLE_PLACEHOLDER)
  let jobs: ParsedOffPortalJob[]

  if (!rulesHaveTitle) {
    jobs = candidates.map((c) => {
      const aiFields: OffPortalAiField[] = ['title']
      let company = ctx.company
      if (company === OFF_PORTAL_COMPANY_PLACEHOLDER && c.company) {
        company = c.company
        aiFields.push('company')
      }
      let location = ctx.location
      let locationFound = ctx.locationFound
      if (!locationFound && c.location) {
        location = c.location
        locationFound = true
        aiFields.push('location')
      }
      // AI hanya boleh memakai tautan yang tertulis di teks, dan itu bisa tautan terpotong ("...%E2%80%A6"): pakai bagian utuhnya.
      let aiApplyUrl = c.applyUrl
      let aiUrlTruncated = false
      if (aiApplyUrl && isTruncatedUrlText(aiApplyUrl)) {
        aiUrlTruncated = true
        const fixed = repairTruncatedUrl(aiApplyUrl)
        // (Penjelasan) `&&` berantai: bagian utuh dipakai hanya bila publik, bukan sosial, bukan WhatsApp; selain itu null.
        aiApplyUrl = fixed && isPublicHttpUrl(fixed) && !detectSocialPostPlatform(fixed) && !isWhatsAppUrl(fixed) ? fixed : null
      }
      const applyUrl = aiApplyUrl ?? ctx.applyUrl
      if (aiApplyUrl && aiApplyUrl !== ctx.applyUrl) aiFields.push('applyUrl')
      const applyEmail = ctx.applyEmail ?? c.applyEmail
      if (!ctx.applyEmail && c.applyEmail) aiFields.push('applyEmail')
      return buildJob(ctx.base, {
        title: c.title,
        company,
        location,
        locationFound,
        description: ctx.description || `${c.title} — ${company}`,
        applyUrl,
        applyEmail,
        whatsappUrl: ctx.whatsappUrl,
        extraction: 'ai',
        aiFields,
        urlTruncated: ctx.urlTruncated || aiUrlTruncated,
      })
    })
  } else {
    const aiCompany = mostCommon(candidates.map((c) => c.company))
    const aiLocation = mostCommon(candidates.map((c) => c.location))
    jobs = result.jobs.map((job) => {
      const aiFields: OffPortalAiField[] = []
      let company = job.company
      if (company === OFF_PORTAL_COMPANY_PLACEHOLDER && aiCompany) {
        company = aiCompany
        aiFields.push('company')
      }
      let location = job.location
      let locationFound = !job.unreadFields.includes('location')
      if (!locationFound && aiLocation) {
        location = aiLocation
        locationFound = true
        aiFields.push('location')
      }
      if (aiFields.length === 0) return job
      return buildJob(ctx.base, {
        title: job.title,
        company,
        location,
        locationFound,
        description: job.description,
        applyUrl: job.applyUrl,
        applyEmail: job.applyEmail,
        whatsappUrl: job.whatsappUrl,
        extraction: 'ai',
        aiFields,
        urlTruncated: ctx.urlTruncated,
      })
    })
  }

  if (!jobs.some((j) => j.extraction === 'ai')) return result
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
  input: OffPortalParseInput,
  now: Date = new Date(),
  ai: OffPortalAiOptions = {},
): Promise<OffPortalParseResult> {
  const { result, ai: ctx } = analyzeOffPortalPosting(input, now)
  // Baris di atas: `const { result, ai: ctx } = ...` adalah destructuring dengan
  // penggantian nama (properti `ai` ditampung di variabel `ctx` karena nama `ai`
  // sudah dipakai parameter). Baris `if` berikut: jalur pembaca halaman hanya
  // dicoba bila ada bekal satu-lowongan (`ctx`) dan pembaca halaman terpasang.
  if (ctx && ai.pageFetch) {
    // Jalur halaman tautan (UAT-015). `.catch(() => null)` menjamin tidak ada galat yang lolos.
    // STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/off-portal-extract.test.ts) | E2E BELUM
    const enriched = await enrichFromPage(result, ctx, ai.pageFetch, ai.log ?? ((line) => console.warn(line))).catch(() => null)
    if (enriched) return enriched
  }
  if (!ai.extract || !ctx) return result
  const reasons = offPortalAiTriggers(result.jobs, ctx.rawText)
  if (reasons.length === 0) return result

  try {
    // `ai.extract!` = non-null assertion TypeScript ("pasti tidak null di sini",
    // sudah dicek di atas). `Promise.resolve().then(...)` membungkus pemanggilan
    // sehingga galat sinkron dari extractor menjadi penolakan Promise yang sama,
    // lalu withOffPortalAiTimeout menolak bila lewat batas waktu.
    const raw = await withOffPortalAiTimeout(
      Promise.resolve().then(() => ai.extract!({ rawText: ctx.rawText, userId: ai.userId, reasons })),
      ai.timeoutMs ?? OFF_PORTAL_AI_TIMEOUT_MS,
    )
    if (raw === null || raw === undefined) return result
    const candidates = normalizeOffPortalAiOutput(raw, ctx.rawText)
    if (candidates.length === 0) return result
    return mergeAiCandidates(result, ctx, candidates)
  } catch (e) {
    // Pesan galat bisa memuat potongan isi permintaan; hanya nama galatnya yang dicatat.
    const line = `[off-portal-ai] gagal (${(e as Error)?.name ?? 'Error'}), memakai parser aturan`
    if (ai.log) ai.log(line)
    else console.warn(line)
    return result
  }
}

// Re-export tiga konstanta placeholder dari off-portal-extract.ts supaya
// pemanggil cukup mengimpor dari file ini.
export { OFF_PORTAL_COMPANY_PLACEHOLDER, OFF_PORTAL_LOCATION_DEFAULT, OFF_PORTAL_TITLE_PLACEHOLDER }
