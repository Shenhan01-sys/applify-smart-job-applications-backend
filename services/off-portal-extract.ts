/**
 * ============================================================================
 * off-portal-extract.ts : pembaca teks lowongan berbasis ATURAN (regex)
 * ============================================================================
 *
 * PERAN FILE
 * Ini "mesin baca" untuk teks lowongan yang tidak terstruktur (caption
 * Instagram/X/LinkedIn, pesan grup WhatsApp, hasil OCR poster). Dari teks bebas
 * ia mengeluarkan: daftar posisi, nama perusahaan, lokasi, tautan lamaran
 * (dan membersihkan tautan yang terpotong). Semuanya deterministik: tidak ada
 * jaringan, tidak ada AI. Kalau suatu bidang tidak terbaca, yang dikembalikan
 * adalah nilai bawaan dan pemanggil menandainya sebagai `unreadFields`.
 * File ini sangat padat regex (regular expression = pola pencocokan teks).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai oleh services/off-portal-ingest.service.ts (parser pratinjau) dan
 *   services/off-portal-ai.service.ts (mengimpor konstanta/pembersih untuk
 *   memvalidasi jawaban AI). Di folder backend hanya dua file itu yang
 *   mengimpornya selain tes.
 * - Rantai ke route: api/routes/jobs.ts `POST /api/jobs/off-portal/parse` ->
 *   parseOffPortalPostingWithAi() (ingest) -> fungsi-fungsi di file ini.
 * - File ini hanya memanggil apply-channel.ts (detectSocialPostPlatform,
 *   hostMatchesDomain, sanitizeHttpUrl) untuk urusan tautan.
 *
 * ANALOGI LARAVEL / MYSQL
 * Mirip helper class berisi banyak fungsi `Str::` dan `preg_match` untuk
 * membersihkan input. Tidak ada query database di sini.
 *
 * DAFTAR ISI (garis besar; tiap fungsi diberi penjelasan di tempatnya)
 * - Konstanta: OFF_PORTAL_*_PLACEHOLDER/DEFAULT, MAX_OFF_PORTAL_ROLES/CANDIDATES
 * - Pemecah baris: FIELD_KEYS, splitCaptionLines(), groupOfKey()
 * - Pembersih: tidy(), stripLeadingPromo(), stripParentheticals(),
 *   stripEmploymentSuffix(), isPromoOnlyLine(), normalizeCopiedPostText()
 * - Tautan: scanTextUrls(), scanApplyKeyUrls(), mergeUrlScans(),
 *   completeUrlsFirst(), isTruncatedUrlText(), repairTruncatedUrl(), maskTruncatedUrls()
 * - Pembaca bidang: extractRoleTitles(), extractCompanyName(),
 *   extractBlockCompany(), validCompanyName(), extractLocationValue(), cleanLocationValue()
 * - Multi-perusahaan: splitCompanyBlocks()
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa memakai regex, bukan NLP atau AI?
 * J: Format caption lowongan di Indonesia relatif berpola ("Posisi: ...",
 *    "Lokasi: ...", "Apply: link"). Regex gratis, cepat, dan hasilnya bisa
 *    diprediksi dan diuji ulang. AI hanya cadangan (off-portal-ai.service.ts).
 * T: Apa yang dilakukan bila nama perusahaan tidak ketemu?
 * J: Dikembalikan placeholder 'Perusahaan (Off-Portal)' dan bidangnya masuk
 *    `unreadFields` sehingga UI meminta pengguna memeriksa.
 * T: Bagaimana tautan yang terpotong "..." dari salinan web X ditangani?
 * J: Tautan terpotong tidak pernah disimpan utuh. Bagian yang masih utuh
 *    (sampai garis miring terakhir) dipulihkan lewat repairTruncatedUrl;
 *    bila tidak bisa dipercaya, dibuang dan pengguna diberi peringatan.
 */
// Dari apply-channel.ts: detectSocialPostPlatform (apakah URL postingan media
// sosial), hostMatchesDomain (apakah host sama atau subdomain dari daftar domain),
// sanitizeHttpUrl (normalkan URL http(s) atau null).
import { detectSocialPostPlatform, hostMatchesDomain, sanitizeHttpUrl } from './apply-channel.js'

/**
 * Ekstraksi deterministik posisi, perusahaan, lokasi, dan tautan lamaran dari teks bebas lowongan off-portal
 * (caption Instagram/X/LinkedIn, grup WhatsApp, teks OCR poster). Dipakai `off-portal-ingest.service.ts`.
 *
 * Pola yang dikenali:
 *   - Pasangan "kunci: nilai" per baris atau sebaris dipisah " - " / " | " ("roles: A, B - location: Remote - apply: https://...").
 *   - Judul bernomor dengan akun: "10. @AnodosFinance", "18. Kraken / @Krak", "@acme is hiring".
 *   - Kalimat umum: "Acme is hiring a Backend Engineer", "PT Maju membuka lowongan Data Analyst", "mencari Staff Admin".
 *   - Daftar bernomor, bullet, atau emoji di bawah header "Posisi:" / "We are hiring:" atau baris pembuka berakhiran ":"
 *     ("... membuka kesempatan untuk posisi:"). Setiap butir menjadi satu posisi (maksimal 10).
 *   - Header promosi ("LOWONGAN KERJA", "WE'RE HIRING!", "OPEN RECRUITMENT", "DIBUTUHKAN SEGERA") bukan posisi dan bukan
 *     perusahaan; posisi diambil dari baris sesudahnya. Label dalam kurung ("(FIKTIF)", "(Hybrid)") dibuang dari nama perusahaan.
 *   - Awalan badan usaha PT/CV, "Perusahaan:", "Company:", serta "Remote" dan nama kota sebagai cadangan lokasi.
 *   - Tempelan multi-perusahaan ("1. @akun - roles: ... - apply: ...", "2. @akun2 - ..."): `splitCompanyBlocks` memecahnya per
 *     butir bernomor supaya tiap perusahaan dibaca sendiri dan tidak ada posisi atau tautan yang tertempel ke perusahaan lain.
 *     Tautan tanpa skema di nilai "apply:" ("kast.xyz/en/careers") dibaca sebagai https.
 *   - Salinan halaman web X: mention dan tautan dirender sebagai elemen link, jadi "1. " / "@akun" dan "apply: " / "https://..."
 *     terpecah per baris. `normalizeCopiedPostText` menyambungnya lebih dulu dan membuang sisa antarmuka (nama dan @akun
 *     penulis di awal, "Show more", "Translate post", tanggal, hitungan views).
 *
 * Tidak ada pemanggilan jaringan atau AI. Bila sebuah bidang tidak terbaca, nilai bawaan dikembalikan dan pemanggil
 * mencatatnya di `unreadFields` agar pengguna tahu perlu memeriksa.
 */

// Nilai bawaan bila posisi/perusahaan/lokasi tidak terbaca dari teks. Pemanggil
// membandingkan hasil dengan konstanta ini untuk menandai bidang "belum terbaca".
export const OFF_PORTAL_TITLE_PLACEHOLDER = 'Lowongan Off-Portal'
export const OFF_PORTAL_COMPANY_PLACEHOLDER = 'Perusahaan (Off-Portal)'  // teks pengganti bila nama perusahaan tidak terbaca
export const OFF_PORTAL_LOCATION_DEFAULT = 'Indonesia'  // lokasi bawaan bila tidak terbaca
/** Batas posisi dari satu lowongan (satu perusahaan). Juga batas keluaran cadangan AI. */
// Batas posisi per satu lowongan (satu perusahaan). Kalau dinaikkan, lebih banyak
// kandidat per caption (juga batas jawaban AI karena off-portal-ai memakainya).
export const MAX_OFF_PORTAL_ROLES = 10
/**
 * Batas kandidat dari satu tempelan yang memuat banyak perusahaan bernomor ("1. @akun - roles: ..."). Satu utas bisa
 * memuat puluhan perusahaan dengan beberapa posisi masing-masing (contoh E2E 27 Nov: 23 perusahaan, 100+ posisi), jadi
 * 10 terlalu kecil. 50 dipilih karena (1) pratinjau dan simpan harus muat dalam satu permintaan, (2) batas lowongan
 * pribadi per pengguna 200 tetap menjaga tabel, dan (3) tiap kandidat membawa deskripsi sebesar blok perusahaannya
 * saja, bukan seluruh utas. Kelebihan tidak dibuang diam-diam: pemanggil menambahkan peringatan berisi jumlah aslinya.
 */
export const MAX_OFF_PORTAL_CANDIDATES = 50

// Dari mana nama perusahaan diperoleh: 'hint' (petunjuk pengguna), 'label'
// ("Perusahaan: X"), 'handle' (@akun), 'phrase' (kalimat "X is hiring"),
// 'url' (ditebak dari domain tautan), 'fallback' (placeholder).
export type ExtractedCompanySource = 'hint' | 'label' | 'handle' | 'phrase' | 'url' | 'fallback'

// Regex pendeteksi URL atau email di sebuah teks: `https?:\/\/` awalan http(s);
// `\bwww\.` awalan www; `[\w.+-]+@[\w-]+\.[\w.-]+` pola email. Flag i = abaikan huruf besar.
const URL_OR_EMAIL_RE = /https?:\/\/|\bwww\.|[\w.+-]+@[\w-]+\.[\w.-]+/i

// Daftar kunci field. Tiap string adalah POTONGAN regex (garis miring terbalik
// ditulis dua kali `\\s` karena berada di dalam string JavaScript; hasilnya `\s`).
// Contoh: 'roles?' = "role" atau "roles"; 'open\\s+roles?' = "open role(s)";
// 'vacanc(?:y|ies)' = vacancy/vacancies; 'apply(?:\\s+(?:here|now|...))?' =
// "apply" dengan akhiran opsional. `.join('|')` menggabungkan semuanya menjadi
// satu pola alternasi "a|b|c" yang dipakai INLINE_SEPARATOR_RE dan
// KEY_VALUE_RE di bawah (SENTENCE_KEY_RE memakai daftar kunci sendiri yang lebih pendek).
// Kalau diubah: menambah kunci di sini otomatis dikenali sebagai pemisah baris
// dan pasangan kunci-nilai; kunci yang tak sengaja terlalu umum bisa memecah
// kalimat biasa.
/** Kunci "kunci: nilai" yang dikenali, dipakai untuk memecah caption sebaris menjadi baris-baris. */
const FIELD_KEYS = [
  'roles?',  // peran (role)
  'open\\s+roles?',  // peran terbuka
  'positions?',  // posisi (position)
  'open\\s+positions?',  // posisi terbuka
  'posisi',  // posisi
  'lowongan',  // lowongan
  'jabatan',  // jabatan
  'job\\s+titles?',  // judul pekerjaan
  'hiring\\s+for',  // hiring for
  'hiring',  // hiring
  'openings?',  // lowongan terbuka (openings)
  'vacanc(?:y|ies)',  // vacancy
  'jobs?',  // jobs
  'locations?',  // lokasi (location)
  'lokasi',  // lokasi
  'penempatan',  // penempatan
  'based\\s+in',  // berbasis di
  'tempat\\s+kerja',  // tempat kerja
  'company',  // company
  'perusahaan',  // perusahaan
  'employer',  // employer
  'apply(?:\\s+(?:here|now|at|via|link|to))?',  // apply here, now, at, via, link
  'how\\s+to\\s+apply',  // how to apply
  'cara\\s+(?:melamar|daftar)',  // cara melamar atau daftar
  'daftar(?:\\s+di)?',  // daftar di
  'lamar(?:\\s+di)?',  // lamar di
  'link(?:\\s+lamaran)?',  // link lamaran
  'salary',  // salary
  'gaji',  // gaji
  'type',  // type
  'tipe',  // tipe
  'deadline',  // deadline
  'requirements?',  // requirements
  'kualifikasi',  // kualifikasi
  'benefits?',  // benefits
].join('|')  // gabungkan semua kunci menjadi satu pola alternatif

// Pemisah sebaris yang memecah caption satu baris menjadi beberapa baris.
// Dibaca: `(?:\s+[-–—|•·]\s+ | \s*[,;]\s+)` = tanda pemisah bersepasi (tanda
// minus/en dash/em dash/pipa/bullet) ATAU koma/titik-koma; lalu `(?=(?:KUNCI)\s*[:：])`
// = lookahead (cek ke depan TANPA ikut mengambil teksnya) bahwa setelah pemisah
// ada sebuah kunci field dan titik dua (biasa `:` atau lebar-penuh `：`).
// Jadi pemisah hanya dianggap pemisah bila diikuti "kunci:". Flag g = semua, i = abaikan kapital.
const INLINE_SEPARATOR_RE = new RegExp(`(?:\\s+[-–—|•·]\\s+|\\s*[,;]\\s+)(?=(?:${FIELD_KEYS})\\s*[:：])`, 'gi')
// Memecah di akhir kalimat ("." "!" "?") bila kalimat berikutnya langsung diawali
// kunci field ("Roles:", "Apply ...:"). Grup `([.!?])` dipertahankan lewat '$1\n' saat diganti.
const SENTENCE_KEY_RE = new RegExp(`([.!?])\\s+(?=(?:roles?|positions?|posisi|locations?|lokasi|company|perusahaan|apply(?:\\s+\\w+)?)\\s*[:：])`, 'gi')
// Mengenali satu baris "kunci: nilai". Grup 1 = kunci, grup 2 = nilai (`(.*)` sisa baris).
// `^` dan `$` mengikat ke awal dan akhir baris.
const KEY_VALUE_RE = new RegExp(`^(${FIELD_KEYS})\\s*[:：]\\s*(.*)$`, 'i')

// Penanda awal baris yang dibuang agar sisa teks bersih: spasi, penyambung emoji
// (‍ = zero-width joiner, ️ = variation selector), emoji
// (`\p{Extended_Pictographic}`, butuh flag u), tanda minus/dash/bullet/panah/'>'.
// Penanda awal baris: nomor ("10."), bullet, panah, emoji.
const LEADING_MARKER_RE = /^[\s\u200d\ufe0f\p{Extended_Pictographic}\-–—•*·▪◦►▶→>]+/u
// Nomor urut di awal baris: 1 sampai 3 digit lalu titik atau kurung tutup, mis. "10. " atau "3) ".
const LEADING_NUMBER_RE = /^\s*\d{1,3}\s*[.)]\s+/

// Kelompok field: posisi, lokasi, perusahaan, cara melamar, atau lainnya.
export type FieldGroup = 'role' | 'location' | 'company' | 'apply' | 'other'

/**
 * Memetakan kunci field mentah ("Open Roles", "Lokasi", "Apply here") ke
 * kelompoknya. Kunci dinormalkan (huruf kecil, spasi tunggal) lalu dicocokkan
 * dengan empat regex daftar kata; tidak cocok -> 'other'.
 * Kalau diubah: kunci yang dipindah kelompok akan dibaca sebagai bidang lain
 * (mis. 'hiring' sebagai role).
 */
function groupOfKey(rawKey: string): FieldGroup {
  // Huruf kecil, spasi dirapatkan
  const key = rawKey.toLowerCase().replace(/\s+/g, ' ').trim()
  if (/^(?:roles?|open roles?|positions?|open positions?|posisi|lowongan|jabatan|job titles?|hiring for|hiring|openings?|vacanc(?:y|ies)|jobs?)$/.test(key))  // kunci kelompok peran (posisi, lowongan, hiring, vacancy)
    return 'role'  // peran
  if (/^(?:locations?|lokasi|penempatan|based in|tempat kerja)$/.test(key)) return 'location'  // kelompok lokasi
  if (/^(?:company|perusahaan|employer)$/.test(key)) return 'company'  // kelompok perusahaan
  if (/^(?:apply(?: (?:here|now|at|via|link|to))?|how to apply|cara (?:melamar|daftar)|daftar(?: di)?|lamar(?: di)?|link(?: lamaran)?)$/.test(key))  // kelompok cara melamar
    return 'apply'  // melamar
  // Kunci lain
  return 'other'
}

// Satu baris caption setelah dipecah: `raw` baris asli, `text` tanpa penanda awal, `kv` pasangan kunci-nilai bila ada.
export interface CaptionLine {
  /** Baris asli (sudah di-trim) termasuk nomor dan bullet. */
  raw: string
  /** Baris tanpa nomor, bullet, atau emoji di awal. */
  text: string
  /** Terisi bila baris berbentuk "kunci: nilai" dengan kunci yang dikenali. */
  kv: { group: FieldGroup; key: string; value: string } | null
}

/**
 * (Penjelasan langkah) splitCaptionLines:
 * 1. Ganti pemisah sebaris dengan baris baru (INLINE_SEPARATOR_RE) dan
 *    pecah di akhir kalimat sebelum kunci (SENTENCE_KEY_RE).
 * 2. Pecah menjadi baris (`\r?\n` menangani Windows dan Unix), buang baris kosong.
 * 3. Per baris: buang nomor dan penanda awal, lalu coba cocokkan KEY_VALUE_RE
 *    untuk mengisi `kv` (group dari groupOfKey, key huruf kecil, value).
 * Mengembalikan array CaptionLine. Kalau diubah: seluruh pembaca di bawah
 * bergantung pada bentuk `lines` ini.
 */
/** Pecah caption sebaris ("@x - roles: A - location: B - apply: C") menjadi baris-baris, lalu kenali pasangan kunci-nilai. */
export function splitCaptionLines(text: string): CaptionLine[] {
  // Dua `replace` berantai: pertama pemisah sebaris menjadi '\n', kedua
  // titik akhir kalimat + kunci menjadi "titik + baris baru".
  const normalized = text.replace(INLINE_SEPARATOR_RE, '\n').replace(SENTENCE_KEY_RE, '$1\n')
  // Daftar baris hasil
  const lines: CaptionLine[] = []
  // Telusuri baris satu per satu
  for (const piece of normalized.split(/\r?\n/)) {
    // Buang spasi di ujung
    const raw = piece.trim()
    if (!raw) continue  // baris kosong dilewati
    // Buang nomor urut ("10. ") lalu penanda awal (bullet/emoji) dari baris.
    const stripped = raw.replace(LEADING_NUMBER_RE, '').replace(LEADING_MARKER_RE, '').trim()
    // `match` mengembalikan array hasil (m[1] = kunci, m[2] = nilai) atau null.
    const m = stripped.match(KEY_VALUE_RE)
    // Simpan baris beserta pecahan kunci dan nilainya
    lines.push({
      raw,  // teks asli
      text: stripped,  // teks tanpa nomor dan penanda di awal
      kv: m ? { group: groupOfKey(m[1]), key: m[1].toLowerCase(), value: m[2].trim() } : null,  // pasangan kunci-nilai bila baris berbentuk "kunci: nilai"
    })
  }
  // Kembalikan semua baris
  return lines
}

// Merapikan nilai: rapatkan spasi, buang tanda baca pemisah di awal dan di akhir
// (titik di akhir sengaja tidak dibuang agar singkatan seperti "Tbk." aman), lalu trim.
function tidy(value: string): string {
  return value  // mulai dari nilai asli
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .replace(/^[\s\-–—|•·,;:.!]+/, '')  // buang tanda baca di awal
    .replace(/[\s\-–—|•·,;:!]+$/, '')  // buang tanda baca di akhir
    .trim()  // buang spasi di ujung
}

// Jumlah kata (dipisah spasi) dalam teks; `filter(Boolean)` membuang string kosong.
function wordCount(value: string): number {
  // Pecah menurut spasi dan hitung kata yang tidak kosong
  return value.split(/\s+/).filter(Boolean).length
}

// ---------------------------------------------------------------------------------------------------------------------
// Header promosi ("LOWONGAN KERJA", "WE'RE HIRING!", "OPEN RECRUITMENT") bukan posisi, dan bukan nama perusahaan.
// ---------------------------------------------------------------------------------------------------------------------

// Frasa promosi sebagai potongan regex. Urutan penting: frasa panjang di depan agar
// "lowongan kerja" tidak terpotong menjadi "lowongan" saja.
// Urutan penting: frasa yang lebih panjang didahulukan supaya "lowongan kerja" tidak terpotong menjadi "lowongan".
const PROMO_PHRASES = [
  "we(?:'|’)?re\\s+hiring",  // we're hiring
  'we\\s+are\\s+hiring',  // we are hiring
  'now\\s+hiring',  // now hiring
  'open\\s+hiring',  // open hiring
  'open\\s+recruitment',  // open recruitment
  '(?:is|are)\\s+hiring',  // is hiring atau are hiring
  'hiring',  // hiring
  'recruitment',  // recruitment
  'rekrutmen',  // rekrutmen
  'job\\s+vacanc(?:y|ies)',  // job vacancy
  'vacanc(?:y|ies)',  // vacancy
  'lowongan\\s+kerja',  // lowongan kerja
  'info\\s+loker',  // info loker
  'loker',  // loker
  'lowongan',  // lowongan
  'kesempatan\\s+(?:karir|karier|kerja)',  // kesempatan karir atau kerja
  'careers?',  // careers
  'karir',  // karir
  'karier',  // karier
  'dibutuhkan\\s+segera',  // dibutuhkan segera
  'dibutuhkan',  // dibutuhkan
  'dicari',  // dicari
  'segera',  // segera
  'urgent',  // urgent
  'join\\s+(?:us|our\\s+team|the\\s+team)',  // join us atau our team
  'bergabunglah',  // bergabunglah
]
// Mencari frasa promosi di mana pun: `\b` batas kata, `(?:a|b|...)` salah satu frasa,
// `(?![\p{L}])` = tidak boleh langsung diikuti huruf lain (agar "hiringx" tidak cocok).
// Flag g (semua), i (abaikan kapital), u (Unicode, wajib untuk `\p{L}`).
const PROMO_ANY_RE = new RegExp(`\\b(?:${PROMO_PHRASES.join('|')})(?![\\p{L}])`, 'giu')
// Frasa promosi di AWAL teks saja (`^`), sekaligus menelan tanda pemisah sesudahnya
// (`[\s:：\-–—|!.,•·]*`). Dipakai stripLeadingPromo.
const PROMO_LEADING_RE = new RegExp(`^(?:${PROMO_PHRASES.join('|')})(?![\\p{L}])[\\s:：\\-–—|!.,•·]*`, 'iu')

// (Penjelasan) isPromoOnlyLine: ganti semua frasa promosi dengan spasi, lalu buang
// semua yang bukan huruf/angka (`[^\p{L}\p{N}]+`); bila tidak ada sisa, teks itu
// murni header promosi (dan emoji/tanda baca).
/** Baris yang seluruh isinya frasa promosi, emoji, dan tanda baca ("LOWONGAN KERJA — WE'RE HIRING! 🚀"). */
export function isPromoOnlyLine(text: string): boolean {
  if (!text.trim()) return false  // teks kosong: bukan baris promosi
  return text.replace(PROMO_ANY_RE, ' ').replace(/[^\p{L}\p{N}]+/gu, '').length === 0  // buang frasa promosi lalu simbol; bila tidak ada huruf atau angka yang tersisa, baris hanya promosi
}

// (Penjelasan) Memangkas frasa promosi di depan paling banyak 6 kali (mis.
// "LOWONGAN KERJA - WE'RE HIRING: Admin" -> "Admin"); berhenti bila tidak ada perubahan.
/** Buang frasa promosi di awal ("LOWONGAN KERJA: Admin" -> "Admin"). */
function stripLeadingPromo(value: string): string {
  // Salinan kerja
  let s = value.trim()
  for (let i = 0; i < 6; i++) {  // ulang paling banyak 6 kali untuk promosi yang bertumpuk
    // Buang satu frasa promosi di awal
    const next = s.replace(PROMO_LEADING_RE, '').trim()
    if (next === s) break  // tidak ada yang berubah: berhenti
    // Lanjutkan dengan sisanya
    s = next
  }
  // Kembalikan teks tanpa promosi di awal
  return s
}

// (Penjelasan regex) `[(\[]([^()[\]]*)[)\]]` = kurung ( atau [ , isi tanpa kurung
// (grup 1), kurung tutup. Bila isi hanya "persero"/"tbk" (badan usaha) dibiarkan,
// selain itu diganti spasi. Replace kedua `[(\[][^()[\]]*$` membuang kurung yang
// tidak tertutup sampai akhir teks.
/** Buang label dalam kurung/siku ("(FIKTIF, untuk uji)", "(Hybrid)"), kecuali bentuk badan usaha "(Persero)" dan "(Tbk)". */
function stripParentheticals(value: string): string {
  return value  // mulai dari teks asli
    .replace(/[(\[]([^()[\]]*)[)\]]/g, (m, inner: string) => (/^\s*(?:persero|tbk)\.?\s*$/i.test(inner) ? m : ' '))  // hapus teks dalam kurung, kecuali (Persero) dan (Tbk)
    .replace(/[(\[][^()[\]]*$/, ' ')  // hapus kurung yang tidak tertutup di akhir
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi di ujung
}

// Kata jenis pekerjaan/mode kerja yang dianggap bukan bagian nama posisi bila
// berada di dalam kurung di akhir judul. `Set` = himpunan untuk pengecekan cepat.
// Jenis pekerjaan dan mode kerja di akhir judul posisi ("Admin Operasional (Full-time)") bukan bagian nama posisi.
const EMPLOYMENT_TERMS = new Set([
  'full-time', 'full time', 'fulltime', 'part-time', 'part time', 'parttime', 'kontrak', 'contract', 'contractor', 'magang',  // jenis ikatan kerja: full time, part time, kontrak, magang
  'internship', 'intern', 'freelance', 'freelancer', 'tetap', 'permanent', 'remote', 'hybrid', 'onsite', 'on-site', 'wfo',  // intern, freelance, tetap, remote, hybrid, onsite, WFO
  'wfh', 'wfa', 'fresh graduate', 'fresh grad', 'penuh waktu', 'paruh waktu', 'harian', 'lepas', 'probation', 'project based',  // WFH, WFA, fresh graduate, penuh waktu, paruh waktu, harian, lepas, probation
])

// (Penjelasan) Memangkas kurung di akhir judul (maksimal 3 lapis) bila SEMUA isinya
// kata di EMPLOYMENT_TERMS. Isi kurung dipecah dengan `/`, `,`, `&`, `+`, `|` atau
// kata dan/atau/and/or. Contoh: "Admin (Full-time / Remote)" -> "Admin".
// Kurung yang berisi hal lain ("Admin (Divisi Keuangan)") dibiarkan. `m.index` = posisi awal kecocokan.
function stripEmploymentSuffix(title: string): string {
  // Salinan judul
  let s = title.trim()
  for (let i = 0; i < 3; i++) {  // ulangi paling banyak 3 kali untuk kurung yang bertumpuk
    // Cari kurung di akhir judul
    const m = s.match(/\s*[(\[]([^()[\]]*)[)\]]\s*$/)
    if (!m) break  // tidak ada kurung: selesai
    // Pecah isi kurung menjadi bagian-bagian
    const parts = m[1]
      .toLowerCase()  // huruf kecil
      .split(/\s*[\/,&+|]\s*|\s+(?:dan|atau|and|or)\s+/)  // pecah pada garis miring, koma, dan, atau
      .map((p) => p.trim())  // rapikan
      .filter(Boolean)  // buang yang kosong
    if (parts.length === 0 || !parts.every((p) => EMPLOYMENT_TERMS.has(p))) break  // ada bagian yang bukan jenis ikatan kerja: kurung itu bagian judul, berhenti
    // Buang kurung jenis ikatan kerja dari judul
    s = s.slice(0, m.index).trim()
  }
  // Kembalikan judul
  return s
}

// ---------------------------------------------------------------------------------------------------------------------
// Tautan lamaran
// ---------------------------------------------------------------------------------------------------------------------

// Satu tautan hasil bacaan (lihat JSDoc di atas deklarasinya).
/** Satu tautan hasil bacaan. `truncated` true bila tautan di teks terpotong elipsis dan yang tersimpan hanya bagian utuhnya. */
export interface UrlToken {
  url: string  // alamat tautan
  truncated: boolean  // true bila tautan terpotong di caption
}

// Hasil pindai tautan: daftar tautan dan jumlah yang terpotong
export interface UrlScan {
  urls: UrlToken[]  // daftar tautan
  /**
   * Jumlah kemunculan tautan terpotong di teks, termasuk yang tidak bisa dipulihkan dan tidak ada di `urls`. Tautan yang sama bisa
   * terhitung dua kali bila dibaca dari dua jalur, jadi pakai hanya sebagai ada atau tidak.
   */
  truncatedCount: number
}

// Penanda elipsis: karakter "…" (U+2026) atau bentuk percent-encoded "%E2%80%A6".
const ELLIPSIS_MARK_RE = /…|%E2%80%A6/i
// Regex pencari URL di teks: `https?:\/\/` lalu `[^\s<>"'\])}`]+` = satu atau lebih
// karakter yang BUKAN spasi, kurung sudut/kurung tutup, tanda kutip, atau backtick
// (agar URL tidak ikut menelan tanda baca penutup). Flag g (semua) dan i.
const TEXT_URL_RE = /https?:\/\/[^\s<>"'\])}`]+/gi
// Situs yang seluruh isinya ada di jalurnya (tautan pendek, WhatsApp, formulir, pohon tautan): potongannya tidak menunjuk ke mana-mana.
// Domain yang seluruh isinya ada di jalurnya (tautan pendek, WhatsApp, formulir,
// pohon tautan). Potongannya tidak menunjuk ke mana-mana sehingga tidak dipulihkan.
const OPAQUE_LINK_DOMAINS = [
  'wa.me',  // WhatsApp (pendek)
  'whatsapp.com',  // WhatsApp
  'forms.gle',  // Google Forms (pendek)
  'forms.office.com',  // Microsoft Forms
  'typeform.com',  // Typeform
  'tally.so',  // Tally
  'airtable.com',  // Airtable
  't.co',  // pemendek tautan X
  'bit.ly',  // pemendek bit.ly
  'tinyurl.com',  // pemendek tinyurl
  's.id',  // pemendek s.id
  'cutt.ly',  // pemendek cutt.ly
  'rebrand.ly',  // pemendek rebrand.ly
  'shorturl.at',  // pemendek shorturl
  'lnkd.in',  // pemendek LinkedIn
  'goo.gl',  // pemendek goo.gl
  'is.gd',  // pemendek is.gd
  'ow.ly',  // pemendek ow.ly
  'rb.gy',  // pemendek rb.gy
  'linktr.ee',  // Linktree
]

// (Catatan) Pemeriksaan: elipsis "…" / "%E2%80%A6" di mana saja, ATAU tiga titik
// atau lebih di akhir (boleh diikuti tanda baca `[,;:!?)]*`). Satu titik di ujung
// tidak dihitung (itu titik akhir kalimat).
/**
 * Teks tautan yang terpotong: diakhiri "…" (U+2026), "..." (tiga titik atau lebih), atau "%E2%80%A6" (bentuk percent-encoded
 * dari U+2026), dan "…" / "%E2%80%A6" di tengah tautan. Web X menampilkan tautan panjang dengan elipsis seperti ini, jadi yang
 * tersalin hanya potongannya. Titik tunggal di ujung bukan elipsis (itu titik akhir kalimat).
 */
export function isTruncatedUrlText(raw: string): boolean {
  // Buang spasi di ujung
  const t = raw.trim()
  // Terpotong bila ada tanda elipsis atau tiga titik di akhir
  return ELLIPSIS_MARK_RE.test(t) || /\.{3,}[,;:!?)]*$/.test(t)
}

// Apakah teks memuat penanda elipsis di mana saja atau tiga titik di akhir.
function hasEllipsisMark(value: string): boolean {
  // Terpotong bila ada tanda elipsis atau tiga titik di akhir
  return ELLIPSIS_MARK_RE.test(value) || /\.{3,}$/.test(value)
}

// Tautan "buram": domain di OPAQUE_LINK_DOMAINS, atau Google Forms (jalur
// /forms atau /u/N/forms di docs.google.com). Hasil `||` dari dua cek.
function isOpaqueLink(host: string, path: string): boolean {
  // Tautan buram: pemendek atau formulir yang ujung aslinya tidak bisa ditebak
  return hostMatchesDomain(host, OPAQUE_LINK_DOMAINS) || (hostMatchesDomain(host, ['docs.google.com']) && /^\/(?:u\/\d+\/)?forms(?:\/|$)/i.test(path))
}

// (Ringkasan algoritma repairTruncatedUrl)
// 1. Buang bagian mulai elipsis. 2. Buang titik-titik dan tanda baca sisa di ujung.
// 3. Pisahkan skema (http/https) dari sisanya; tolak skema lain atau ada spasi.
// 4. Bila ada `?` atau `#`, jalurnya dianggap utuh: ambil sampai sebelum itu.
//    Bila tidak ada, ambil sampai garis miring terakhir (segmen terakhir diduga terpotong);
//    tanpa garis miring sama sekali (host mungkin terpotong) -> null.
// 5. Normalkan lewat sanitizeHttpUrl (skema bawaan https), tolak bila masih ada elipsis
//    atau tautan buram. Mengembalikan URL utuh atau null.
/**
 * Pulihkan bagian utuh dari tautan yang terpotong, atau null bila tidak ada yang bisa dipercaya. Tautan dipotong ke `/` terakhir
 * sebelum elipsis, karena segmen terakhir hampir pasti terpotong di tengah ("wirexapp.com/company/career…" menjadi
 * "https://wirexapp.com/company/"). Bila elipsis jatuh di query atau fragmen, jalurnya sudah utuh dan hanya sisanya yang dibuang.
 * Tanpa jalur sama sekali ("wirexapp.co…") nama host sendiri mungkin terpotong, jadi hasilnya null: domain tebakan bisa menunjuk
 * ke situs orang lain. Tautan pendek, WhatsApp, dan formulir juga null karena potongannya tidak menunjuk ke mana-mana.
 * Hasilnya tidak pernah memuat elipsis.
 */
export function repairTruncatedUrl(raw: string): string | null {
  // Salinan kerja
  let s = raw.trim()
  // Posisi tanda elipsis
  const mark = s.search(ELLIPSIS_MARK_RE)
  // `search` mengembalikan indeks kecocokan pertama atau -1; `slice(0, mark)` memotong
  // semua mulai elipsis.
  if (mark >= 0) s = s.slice(0, mark)
  // Replace pertama: buang rangkaian "..." beserta tanda baca di kiri-kanannya di
  // ujung teks. Replace kedua: buang tanda baca sisa di ujung (`[,;:!?)]+$`).
  s = s.replace(/[,;:!?)]*\.{3,}[,;:!?)]*$/, '').replace(/[,;:!?)]+$/, '')
  // Pisahkan skema (http atau https)
  const scheme = /^https?:\/\//i.exec(s)
  // Bagian sesudah skema
  const rest = scheme ? s.slice(scheme[0].length) : s
  // Skema lain ("ftp://", "javascript:") bukan tautan lamaran; titik dua yang disusul angka adalah port.
  // Regex ketiga: `^[a-z][a-z0-9+.-]*:(?!\d)` = diawali sesuatu seperti nama skema lalu titik dua
  // yang TIDAK diikuti angka. Titik dua + angka berarti nomor port ("host:8080"), bukan skema.
  if (!rest || /\s/.test(rest) || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(rest)) return null
  // Posisi awal query atau fragment
  const query = rest.search(/[?#]/)
  // Bagian inti tautan tanpa query
  let core: string
  if (query >= 0) {  // ada query
    // Potong sebelum query
    core = rest.slice(0, query)
  } else {  // tidak ada query
    // Garis miring terakhir
    const lastSlash = rest.lastIndexOf('/')
    if (lastSlash < 0) return null  // tidak ada garis miring: tidak bisa diperbaiki
    // Potong di garis miring terakhir; segmen terakhir yang terpotong dibuang
    core = rest.slice(0, lastSlash + 1)
  }
  if (!core) return null  // tidak ada inti: gagal
  // Skema dipertahankan (huruf kecil) bila ada; bila tidak, dipakai 'https://'.
  const safe = sanitizeHttpUrl(`${scheme ? scheme[0].toLowerCase() : 'https://'}${core}`)
  if (!safe || hasEllipsisMark(safe)) return null  // tidak aman atau masih ada elipsis: gagal
  // Objek URL untuk memeriksa host
  const u = new URL(safe)
  // Tautan buram tidak diperbaiki karena ujung aslinya tidak diketahui; selain itu kembalikan hasil perbaikan
  return isOpaqueLink(u.hostname, u.pathname) ? null : safe
}

/**
 * Tautan bersekema di teks. Yang terpotong elipsis tidak disimpan utuh: dipulihkan lewat `repairTruncatedUrl` dan ditandai
 * `truncated`, atau dibuang bila tidak bisa dipulihkan. Selain itu sama dengan `extractUrlsFromText`.
 */
export function scanTextUrls(text: string): UrlScan {
  // Hasil awal kosong
  const scan: UrlScan = { urls: [], truncatedCount: 0 }
  if (!text) return scan  // tidak ada teks: hasil kosong
  // `text.match(TEXT_URL_RE)` dengan regex ber-flag g mengembalikan SEMUA kecocokan sebagai array
  // (atau null bila tidak ada, maka `?? []`). Per URL: bila terpotong, dipulihkan; bila utuh,
  // tanda baca penutup di ujung (`[.,;:!?)]+$`) dibuang lalu dinormalkan lewat sanitizeHttpUrl.
  for (const m of text.match(TEXT_URL_RE) ?? []) {
    // Tanda terpotong
    const truncated = isTruncatedUrlText(m)
    // Perbaiki bila terpotong; kalau tidak, bersihkan tanda baca di akhir
    const candidate = truncated ? repairTruncatedUrl(m) : sanitizeHttpUrl(m.replace(/[.,;:!?)]+$/, ''))
    if (truncated) scan.truncatedCount++  // hitung tautan terpotong
    if (!candidate) continue  // tidak ada tautan layak: lewati
    // Efek samping: `scan.urls` diisi lewat addUrlToken (tanpa duplikat).
    addUrlToken(scan.urls, { url: candidate, truncated })
  }
  // Kembalikan hasil
  return scan
}

// (Penjelasan) Mencari tautan yang sama di daftar. Belum ada: ditambahkan. Sudah ada dan
// token baru utuh: tanda `truncated` pada yang lama diturunkan jadi false (mengubah
// objek `existing` langsung / efek samping).
/** Tambahkan tanpa duplikat. Tautan yang utuh di satu tempat tidak dianggap terpotong karena potongannya muncul di tempat lain. */
function addUrlToken(list: UrlToken[], token: UrlToken): void {
  // Cari token dengan tautan yang sama
  const existing = list.find((t) => t.url === token.url)
  if (!existing) list.push(token)  // belum ada: tambahkan
  else if (!token.truncated) existing.truncated = false  // sudah ada tetapi versi baru utuh: tandai utuh
}

// Menggabungkan beberapa UrlScan menjadi satu. Parameter sisa `...scans: UrlScan[]`
// menerima sejumlah argumen (rest parameter, mirip `func_get_args()` di PHP).
// Urutan argumen = urutan prioritas. `truncatedCount` dijumlahkan; `{ ...token }`
// menyalin objek agar yang asli tidak ikut berubah saat addUrlToken menurunkan flag.
export function mergeUrlScans(...scans: UrlScan[]): UrlScan {
  // Hasil gabungan kosong
  const merged: UrlScan = { urls: [], truncatedCount: 0 }
  // Telusuri tiap hasil
  for (const scan of scans) {
    // Jumlahkan tautan terpotong
    merged.truncatedCount += scan.truncatedCount
    // Gabungkan token tanpa duplikat
    for (const token of scan.urls) addUrlToken(merged.urls, { ...token })
  }
  // Kembalikan hasil gabungan
  return merged
}

// (Penjelasan) Dua `filter` dengan penyebaran (`...`) menyusun array baru: dulu yang
// utuh, lalu yang hasil pemulihan; urutan asli di tiap kelompok dipertahankan.
/** Urutan pilihan tautan: yang utuh lebih dulu (urutan asli dipertahankan), lalu hasil pemulihan tautan terpotong. */
export function completeUrlsFirst(tokens: UrlToken[]): UrlToken[] {
  // Tautan utuh lebih dulu, lalu yang terpotong
  return [...tokens.filter((t) => !t.truncated), ...tokens.filter((t) => t.truncated)]
}

// (Penjelasan) `replace` dengan fungsi: setiap URL yang cocok TEXT_URL_RE diganti
// spasi bila terpotong, atau dibiarkan (`m`) bila utuh.
/** Salinan teks tanpa tautan bersekema yang terpotong, untuk pembacaan yang tidak boleh memungut tautan rusak (klasifikasi kanal). */
export function maskTruncatedUrls(text: string): string {
  if (!text) return text  // teks kosong: tidak diubah
  // Ganti tautan terpotong dengan spasi agar tidak terbaca sebagai tautan
  return text.replace(TEXT_URL_RE, (m) => (isTruncatedUrlText(m) ? ' ' : m))
}

// (Penjelasan) Hanya baris berkunci "apply:/link:/daftar:/lamar" (group 'apply') yang diproses.
// `line.kv?.group` memakai optional chaining (`?.`): bila `kv` null hasilnya undefined
// dan baris dilewati. Nilai dipindai URL bersekema; bila tidak ada sama sekali, dicoba
// bentuk tanpa skema (domain telanjang).
/** URL yang ditulis sebagai nilai "apply:" / "link:" / "daftar:" (didahulukan sebagai tautan lamaran). */
export function scanApplyKeyUrls(lines: CaptionLine[]): UrlScan {
  // Kumpulan hasil pindai
  const scans: UrlScan[] = []
  // Telusuri baris
  for (const line of lines) {
    if (line.kv?.group !== 'apply') continue  // bukan baris cara melamar: lewati
    // Nilai baris
    const value = line.kv.value
    // Pindai tautan di nilai
    const scan = scanTextUrls(value)
    // Simpan hasil
    scans.push(scan)
    // Tanpa skema: "apply: www.acme.com/careers" atau "apply: acme.com/jobs".
    if (scan.urls.length === 0 && scan.truncatedCount === 0) {
      // Regex "domain telanjang": `^(?:www\.)?` awalan www opsional; `[a-z0-9][a-z0-9-]*` label
      // pertama; `(?:\.[a-z0-9-]+)*` label tambahan; `\.[a-z]{2,}` akhiran (TLD) minimal 2
      // huruf; `(?:\/\S*)?` jalur opsional. Contoh: "acme.com/jobs", "www.acme.id".
      const bare = value.match(/^(?:www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?/i)
      // `!/@/.test(bare[0])` menolak yang mengandung '@' (alamat email, bukan tautan).
      if (bare && !/@/.test(bare[0])) {
        // `token` = kata pertama nilai (`^\S+` sampai spasi pertama); `?.[0] ?? bare[0]` = cadangan.
        const token = value.match(/^\S+/)?.[0] ?? bare[0]
        if (isTruncatedUrlText(token)) {  // tautan telanjang terpotong
          // Perbaiki
          const fixed = repairTruncatedUrl(token)
          // Simpan hasil perbaikan
          scans.push({ urls: fixed ? [{ url: fixed, truncated: true }] : [], truncatedCount: 1 })
        } else {  // tautan telanjang utuh
          // Skema https:// ditambahkan, tanda baca di ujung dibuang, lalu dinormalkan.
          const safe = sanitizeHttpUrl(`https://${bare[0].replace(/[.,;:!?)]+$/, '')}`)
          if (safe) scans.push({ urls: [{ url: safe, truncated: false }], truncatedCount: 0 })  // aman: simpan
        }
      }
    }
  }
  // Gabungkan semua hasil
  return mergeUrlScans(...scans)
}

// ---------------------------------------------------------------------------------------------------------------------
// Posisi
// ---------------------------------------------------------------------------------------------------------------------

// Header tanpa tanda ":" hanya untuk frasa yang jelas; kata umum (roles, positions, hiring, jobs) wajib diikuti ":" atau "-".
// ROLE_HEADER_RE: awal baris yang menandakan header daftar posisi. Kata jelas
// (posisi, lowongan kerja, we're/we are hiring, dibutuhkan, terbuka untuk) cukup
// berdiri sendiri. Kata umum (roles, positions, jabatan, job titles, hiring for,
// hiring, jobs, openings, vacancies) hanya dihitung bila di belakangnya ada ":" atau
// tanda hubung: itulah `(?=\s*[:\-–—])` (lookahead = hanya mengecek, tidak ikut diambil).
// `\b` di akhir memastikan batas kata. Flag i = tidak peka huruf besar-kecil.
const ROLE_HEADER_RE =
  /^(?:posisi|lowongan(?:\s+kerja)?|we(?:'|’)?re hiring|we are hiring|dibutuhkan|terbuka untuk|(?:open\s+)?roles?(?=\s*[:\-–—])|(?:open\s+)?positions?(?=\s*[:\-–—])|jabatan(?=\s*[:\-–—])|job\s+titles?(?=\s*[:\-–—])|hiring\s+for(?=\s*[:\-–—])|hiring(?=\s*[:\-–—])|(?:jobs?|openings?|vacanc(?:y|ies))(?=\s*[:\-–—]))\b/i  // pola awal bagian peran (posisi, lowongan, dibutuhkan, roles)
// ROLE_SECTION_END_RE: kata di awal baris yang menandai bagian posisi sudah berakhir
// (kualifikasi, persyaratan, benefit, cara melamar, lokasi, gaji, deadline, tentang, dst).
const ROLE_SECTION_END_RE =
  /^(?:kualifikasi|persyaratan|requirements?|syarat|benefits?|cara melamar|how to apply|kirim cv|lokasi|locations?|penempatan|apply|company|perusahaan|salary|gaji|deadline|tentang|about)\b/i  // pola akhir bagian peran (kualifikasi, persyaratan, lokasi, cara melamar)
// ROLE_NOISE_RE: baris yang seluruhnya kata pengisi ("now", "asap", "urgent", "segera",
// "ya", "yuk", ...) dengan boleh diikuti tanda baca (`\W*$`); bukan nama posisi.
const ROLE_NOISE_RE = /^(?:now|asap|urgent|immediately|segera|sekarang|here|ini|dibuka|open|ya|yuk|nih|guys|everyone)\W*$/i
// ROLE_WORD_RE: tes heuristik "apakah teks ini terdengar seperti nama jabatan?" Berisi
// kata umum jabatan (engineer, developer, manager, analyst, admin, staff, kasir, barista,
// koki, driver, teknisi, ...). Dibangun dari array kata lalu digabung `|` di dalam
// template literal; `?` setelah huruf membuat bentuk jamak opsional (mis. 'engineers?').
// Kalau diubah: menambah kata di sini membuat baris dengan kata itu dianggap posisi;
// menghapus kata bisa membuat posisi sah tidak dikenali dan bidang jadi "belum terbaca".
const ROLE_WORD_RE = new RegExp(
  // Kata yang menandakan sebuah jabatan
  `\\b(?:${[
    'engineers?', 'developers?', 'programmers?', 'designers?', 'managers?', 'analysts?', 'admin(?:istrator)?', 'staff', 'officers?',  // engineer, developer, programmer, designer, manager, analyst, admin, staff
    'specialists?', 'executives?', 'assistants?', 'interns?', 'internship', 'magang', 'marketing', 'sales', 'accountants?', 'akuntan',  // specialist, executive, assistant, intern, magang, marketing, sales, akuntan
    'kasir', 'drivers?', 'supervisors?', 'leads?', 'heads?', 'directors?', 'consultants?', 'researchers?', 'scientists?', 'architects?',  // kasir, driver, supervisor, lead, head, director, consultant, researcher
    'writers?', 'editors?', 'operators?', 'teknisi', 'barista', 'koki', 'customer', 'support', 'recruiters?', 'hrd?', 'qa', 'devops',  // writer, editor, operator, teknisi, barista, koki, support, recruiter, QA, DevOps
    'product', 'content', 'creative', 'pelayan', 'sekretaris', 'apoteker', 'perawat', 'guru', 'dosen', 'kurir', 'gudang',  // product, content, creative, pelayan, sekretaris, apoteker, perawat, guru, dosen
    'coordinators?', 'koordinator', 'agents?', 'representatives?', 'associates?', 'technicians?', 'mechanics?', 'cashiers?',  // koordinator, agent, representative, associate, technician, mechanic, cashier
    'waiters?', 'chefs?', 'cooks?', 'tutors?', 'trainers?', 'auditors?', 'lawyers?', 'strategists?', 'producers?', 'animators?',  // waiter, chef, cook, tutor, trainer, auditor, lawyer, strategist, producer
    'illustrators?', 'photographers?', 'videographers?', 'copywriters?', 'buyers?', 'planners?', 'clerks?', 'secretary', 'receptionist',  // illustrator, photographer, videographer, copywriter, buyer, planner, clerk
    'resepsionis', 'satpam', 'security', 'cleaning', 'helper', 'packing', 'penjaga', 'penjahit', 'tukang',  // resepsionis, satpam, security, cleaning, helper, packing, penjaga, penjahit, tukang
  // akhir daftar kata
  ].join('|')})\\b`,
  'i',  // tidak membedakan huruf besar dan kecil
)
// GREETING_LINE_RE: baris pembuka sapaan/ajakan (halo, hai, selamat, dear, yth, info, loker,
// urgent, dicari, yuk, thread "1/5", ...) yang bukan nama posisi.
const GREETING_LINE_RE =
  /^(?:halo|hai|hi|hello|hey|selamat|dear|kepada|yth|assalamualaikum|info|loker|lowongan kerja|vacancy|urgent|dicari|check|cek|yuk|ayo|guys|gaes|teman|thread|\d+\s*\/\s*\d+)\b/i  // baris sapaan atau pembuka (halo, selamat, dear, info loker)
// NON_TITLE_LINE_RE: baris yang diawali kata keterangan lamaran (kirim, email, hubungi,
// apply, kualifikasi, persyaratan, salary, lokasi, ...) sehingga bukan judul posisi.
const NON_TITLE_LINE_RE =
  /^(?:kirim|send|email|e-mail|hubungi|contact|info|apply|daftar|lamar|cara|kualifikasi|persyaratan|requirements?|syarat|benefits?|salary|gaji|deadline|lokasi|location|penempatan)\b/i  // baris yang bukan judul (kirim, hubungi, kualifikasi, gaji)

// (Penjelasan regex) `(?<!\b[A-Za-z]{1,3})` = negative lookbehind: titik tidak boleh didahului
// kata 1-3 huruf (singkatan "Sr", "Jr", "Mr"); `[.!?]\s+` tanda akhir kalimat + spasi;
// `(?=[A-Z0-9])` kalimat berikutnya diawali huruf kapital/angka. `m.index` = posisi
// kecocokan; teks dipotong sebelum titik itu.
/** Potong di akhir kalimat pertama, kecuali titik singkatan seperti "Sr." atau "Jr.". */
function firstSentence(value: string): string {
  // Potong di akhir kalimat pertama, tetapi bukan singkatan
  const m = value.match(/(?<!\b[A-Za-z]{1,3})[.!?]\s+(?=[A-Z0-9])/)
  return m && m.index !== undefined ? value.slice(0, m.index) : value  // ada akhir kalimat: potong di sana
}

// (Penjelasan) cleanRoleToken: dari ujung kanan buang spasi, penyambung emoji (karakter
// tak terlihat U+200D dan U+FE0F tertulis langsung di regex) dan emoji; dari kiri buang
// "and/dan/&/+" di depan; buang titik/tanda seru di akhir; lalu tidy().
function cleanRoleToken(value: string): string {
  return tidy(  // rapikan hasil
    value  // nilai
      .trim()  // buang spasi
      .replace(/[\s‍️\p{Extended_Pictographic}]+$/u, '')  // buang emoji dan spasi tak terlihat di akhir
      .replace(/^(?:and|dan|&|\+)\s+/i, '')  // buang kata sambung di awal (and, dan, &, +)
      .replace(/[.!]+$/, ''),  // buang tanda titik atau seru di akhir
  )
}

// Kelayakan token sebagai nama posisi: panjang 3 sampai 80, bukan URL/email, bukan kata
// pengisi (ROLE_NOISE_RE), dan mengandung minimal satu huruf Latin.
function isPlausibleRole(token: string): boolean {
  // Panjang 3 sampai 80 huruf, bukan tautan atau email, bukan kata sisipan, dan memuat huruf
  return token.length >= 3 && token.length <= 80 && !URL_OR_EMAIL_RE.test(token) && !ROLE_NOISE_RE.test(token) && /[A-Za-z]/.test(token)
}

/** Pecah daftar posisi ("A, B; C | D") di koma tingkat atas. Koma di dalam kurung dan tanda "/" tanpa spasi tidak memecah. */
export function splitRoleList(value: string): string[] {
  // Ambil kalimat pertama
  const text = firstSentence(value.replace(/\s+/g, ' ').trim())
  // Potongan jabatan
  const parts: string[] = []
  // Kedalaman kurung
  let depth = 0
  // Potongan yang sedang dibentuk
  let current = ''
  // `for (const ch of text)` iterasi per karakter (per code point Unicode). Penghitung
  // `depth` melacak kurung buka/tutup agar koma di dalam kurung tidak memecah nama posisi.
  // Telusuri karakter satu per satu
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth++  // kurung buka menambah kedalaman
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)  // kurung tutup mengurangi kedalaman
    // Pemisah di tingkat teratas (depth 0): koma, titik-koma, pipa, bullet; pecah di sini.
    if (depth === 0 && (ch === ',' || ch === ';' || ch === '|' || ch === '•' || ch === '·')) {
      // Pisah di sini: simpan potongan
      parts.push(current)
      // Mulai potongan baru
      current = ''
      // Lanjut ke karakter berikutnya
      continue
    }
    // Tambahkan karakter ke potongan
    current += ch
  }
  // Simpan potongan terakhir
  parts.push(current)
  // Daftar jabatan hasil
  const roles: string[] = []
  // Telusuri tiap potongan
  for (const part of parts) {
    // Garis miring DENGAN spasi di kedua sisi (" / ") memisahkan dua posisi; "UI/UX"
    // (tanpa spasi) dibiarkan sebagai satu.
    for (const piece of part.split(/\s+\/\s+/)) {
      // Rapikan potongan
      const token = cleanRoleToken(piece)
      // Simpan bila masuk akal sebagai jabatan
      if (isPlausibleRole(token)) roles.push(token)
    }
  }
  // Kembalikan daftar jabatan
  return roles
}

// Pola kalimat yang menyiratkan posisi, dicoba berurutan; grup tangkapan 1 adalah calon
// nama posisi (sampai ujung baris, 3-90 karakter). Dari atas ke bawah:
// 1) "hiring (for) a/an/the X"; 2) "hiring for X"; 3) "looking for/seeking/mencari/
// membutuhkan/butuh X"; 4) "membuka/buka/ada lowongan (kerja) (untuk) (posisi) X";
// 5) "lowongan (kerja) X di/at ..." (posisi di antara "lowongan" dan "di"); 6) "join(ing) ... as X";
// 7) "bergabung dengan/di/bersama ... sebagai X"; 8) "dicari (cepat/segera/urgent/banget) X".
const PHRASE_ROLE_PATTERNS: RegExp[] = [
  /\bhiring\s+(?:for\s+)?(?:an?|the)\s+(.{3,90})$/i,  // "hiring for an atau the X"
  /\bhiring\s+for\s+(.{3,90})$/i,  // "hiring for X"
  /\b(?:looking\s+for|seeking|mencari|membutuhkan|butuh)\s+(?:an?\s+|seorang\s+|the\s+)?(.{3,90})$/i,  // "looking for, mencari, membutuhkan X"
  /\b(?:membuka|buka|ada)\s+lowongan\s+(?:kerja\s+)?(?:untuk\s+)?(?:posisi\s+)?(.{3,90})$/i,  // "membuka lowongan untuk posisi X"
  /\blowongan\s+(?:kerja\s+)?(.{3,60}?)\s+(?:di|at)\s+\S/i,  // "lowongan X di Y"
  /\bjoin(?:ing)?\s+.{2,40}?\s+as\s+(?:an?\s+)?(.{3,60})$/i,  // "join Y as X"
  /\bbergabung\s+(?:dengan|di|bersama)\s+.{2,40}?\s+sebagai\s+(.{3,60})$/i,  // "bergabung dengan Y sebagai X"
  // "Dicari cepat! Staff Admin & Kasir di Kopi Ruang Kerja": kata seru setelah "dicari" bukan akhir frasa.
  /\bdicari\b[\s!:,.-]*(?:(?:cepat|segera|urgent|banget)\b[\s!:,.-]*)*(.{3,90})$/i,
]

// "Mencari kandidat untuk bergabung" menyebut orang secara umum, bukan nama posisi.
// Kata yang merujuk orang secara umum (kandidat, karyawan, pelamar, tim, ...). Hasil dari
// pola kalimat yang HANYA berisi kata ini ditolak karena bukan nama posisi.
const GENERIC_PEOPLE_RE =
  /^(?:kandidat|calon(?:\s+karyawan)?|karyawan|pegawai|pelamar|tenaga(?:\s+kerja)?|orang|talenta?|talents?|candidates?|people|anggota(?:\s+tim)?|rekan|teman(?:\s+baru)?|member(?:\s+baru)?|tim|team)\b/i  // kata umum untuk orang (kandidat, karyawan, pelamar) yang bukan jabatan

// (Penjelasan) rolesFromPhrase: untuk tiap pola, ambil kalimat pertama dari grup tangkapan,
// potong di kata sambung (to/untuk/yang/who/dengan/for/di/at/in/on/@/—/–) dan di " - ...",
// pecah daftar lewat splitRoleList, lalu saring: maksimal 7 kata per posisi dan buang
// kata orang umum. Pola pertama yang menghasilkan posisi menang.
function rolesFromPhrase(lineText: string): string[] {
  // Coba tiap pola kalimat
  for (const re of PHRASE_ROLE_PATTERNS) {
    // Cocokkan pola dengan baris
    const m = lineText.match(re)
    if (!m) continue  // tidak cocok: coba pola berikutnya
    // Ambil kalimat pertama
    let phrase = firstSentence(m[1])
    // Potong di kata penghubung (untuk, yang, with, di, at)
    phrase = phrase.split(/\s+(?:to|untuk|yang|who|that|with|dengan|for|di|at|in|on|@|—|–)\s+/i)[0]
    // Buang keterangan sesudah tanda hubung
    phrase = phrase.replace(/\s[-–—]\s.*$/, '')
    // Pecah jadi daftar jabatan; buang yang terlalu panjang atau sekadar kata umum untuk orang
    const roles = splitRoleList(phrase).filter((r) => wordCount(r) <= 7 && !(GENERIC_PEOPLE_RE.test(r) && !ROLE_WORD_RE.test(r)))
    if (roles.length > 0) return roles  // ada hasil: kembalikan
  }
  // Tidak ada pola yang cocok
  return []
}

// Baris pembuka daftar posisi tanpa kata "Posisi:" ("... membuka kesempatan untuk posisi:", "Kami mencari kandidat ...:").
// Regex bantu daftar posisi: INTRO_LINE_RE (baris berakhir titik dua), INTRO_EXPLICIT_RE
// (menyebut posisi/jabatan/roles/lowongan/dibutuhkan/dicari), INTRO_GENERIC_RE (kata kerja
// rekrutmen: mencari, membuka, merekrut, bergabung, ...), LIST_MARKER_RE (butir "-", "•", "1.",
// "2)"), EMOJI_MARKER_RE (baris diawali emoji).
const INTRO_LINE_RE = /[:：]\s*$/
const INTRO_EXPLICIT_RE = /\b(?:posisi|jabatan|positions?|roles?|lowongan|dibutuhkan|dicari)\b/i  // kata penanda eksplisit daftar posisi (posisi, jabatan, dibutuhkan)
const INTRO_GENERIC_RE = /\b(?:mencari|membutuhkan|butuh|hiring|membuka|merekrut|rekrut\w*|bergabung|join|bidang|kandidat|looking\s+for|seeking)\b/i  // kata kerja pembuka daftar posisi (mencari, merekrut, join, looking for)
const LIST_MARKER_RE = /^(?:[-•*▪◦►▶→]|\d{1,3}[.)])\s+/  // penanda butir daftar (strip, titik, nomor)
const EMOJI_MARKER_RE = /^[\p{Extended_Pictographic}]/u  // penanda butir berupa emoji

// (Penjelasan) Syarat satu baris biasa dianggap nama posisi: bukan pasangan kunci-nilai,
// 3-80 karakter, maksimal 8 kata; bukan URL/email/hashtag/mention; bukan baris keterangan,
// akhir bagian, atau promo; bukan kalimat "X is hiring"; dan memuat kata jabatan (ROLE_WORD_RE).
/** Baris biasa tepat sesudah header/pembuka yang masuk akal sebagai satu nama posisi ("Junior Business Analyst"). */
function looksLikeRoleLine(line: CaptionLine): boolean {
  // Teks baris
  const t = line.text
  if (line.kv || t.length < 3 || t.length > 80 || wordCount(t) > 8) return false  // baris kunci-nilai atau terlalu pendek, panjang, atau banyak kata: bukan jabatan
  if (URL_OR_EMAIL_RE.test(t) || /^[#@]/.test(t) || /(?:^|\s)@\w+/.test(t)) return false  // mengandung tautan, email, tagar, atau sebutan akun: bukan jabatan
  if (NON_TITLE_LINE_RE.test(t) || ROLE_SECTION_END_RE.test(t) || isPromoOnlyLine(t)) return false  // baris bukan judul, akhir bagian, atau murni promosi
  if (/\b(?:is|are|sedang|lagi)\s+(?:now\s+)?hiring\b|\bmembuka\b|\bmerekrut\b|\bmencari\b/i.test(t)) return false  // baris kalimat "sedang hiring" atau "mencari": bukan jabatan
  // Jabatan bila ada kata jabatan di dalamnya
  return ROLE_WORD_RE.test(t)
}

// Keadaan satu "bagian daftar posisi" yang sedang dibaca saat memproses baris demi baris.
interface RoleSection {
  /** true bila dibuka header/pembuka yang menyebut "posisi"/"dibutuhkan": butir bullet apa adanya dianggap posisi. */
  explicit: boolean
  /** Baris biasa berikutnya masih boleh menjadi satu posisi ("baris berikut sesudah header"). */
  justOpened: boolean
  /** Baris biasa sebelumnya diterima sebagai posisi, jadi baris pendek berikutnya yang mirip posisi juga diterima. */
  plainRun: boolean
  items: string[]  // butir jabatan di bagian ini
}

/**
 * (Penjelasan algoritma extractRoleTitles) Tiga strategi, dicoba berurutan sampai ada hasil:
 * 1. Header/daftar: baris header ("Posisi:", "Dibutuhkan:", "We are hiring:"), baris pembuka
 *    berakhiran ":" atau header promosi mulai sebuah bagian; butir di bawahnya menjadi posisi.
 *    Juga mengambil posisi yang tertulis sebaris sesudah header (mis. "Roles: A, B").
 * 1b. Bila belum ada hasil: baris pertama berbentuk judul "Role - Company" / "Role @ Company"
 *    / "Role at Company" (judul halaman portal).
 * 2. Kalimat umum ("X is hiring a Backend Engineer", "membuka lowongan Data Analyst").
 * 3. Cadangan: baris pertama yang masuk akal sebagai judul.
 * Bila semuanya gagal: [OFF_PORTAL_TITLE_PLACEHOLDER]. Teks kosong langsung placeholder.
 * Hasil tanpa duplikat (Set) dan dipotong sampai `max`.
 * Kalau diubah: urutan strategi menentukan mana yang menang; mengganti urutan dapat
 * membuat kalimat badan lowongan dipakai sebagai judul.
 */
/**
 * Ekstrak 1..N nama posisi dari poster/caption (kunci "roles:", header + daftar, atau kalimat umum).
 * `max` membatasi jumlah posisi (bawaan satu lowongan); blok perusahaan pada tempelan multi-perusahaan memberi batas yang lebih besar.
 */
export function extractRoleTitles(text: string, max: number = MAX_OFF_PORTAL_ROLES): string[] {
  if (!text.trim()) return [OFF_PORTAL_TITLE_PLACEHOLDER]  // teks kosong: pakai judul pengganti
  // Pecah teks menjadi baris
  const lines = splitCaptionLines(text)
  // Daftar jabatan hasil
  const roles: string[] = []
  // Closure `push`: memasukkan sejumlah posisi ke `roles`; mengembalikan true bila batas `max` tercapai.
  const push = (list: string[]): boolean => {
    // Tambahkan jabatan satu per satu
    for (const r of list) {
      // Simpan jabatan
      roles.push(r)
      if (roles.length >= max) return true  // batas jumlah tercapai
    }
    return false  // belum penuh
  }

  // 1. Header posisi ("Posisi:", "Dibutuhkan:", "We are hiring:"), baris pembuka ("... untuk posisi:"), atau header
  //    promosi ("LOWONGAN KERJA") yang diikuti baris posisi. Butir bernomor atau berbutir di bawahnya menjadi posisi sendiri-sendiri.
  // Dibungkus objek supaya penyempitan tipe TypeScript tidak salah paham atas perubahan di dalam closure.
  // (Penjelasan) `state.section` adalah bagian daftar yang sedang terbuka (atau null). `full`
  // menandai batas `max` sudah tercapai. Closure `flush` menutup bagian dan memindahkan butirnya
  // ke `roles` (bagian umum hanya diterima bila minimal setengah butir tampak seperti nama posisi);
  // closure `open` menutup bagian lama lalu membuka yang baru.
  const state: { section: RoleSection | null } = { section: null }
  // Penanda bahwa jumlah jabatan sudah penuh
  let full = false
  // Tutup bagian yang sedang terbuka
  const flush = (): void => {
    // Bagian saat ini
    const sec = state.section
    // Kosongkan bagian aktif
    state.section = null
    if (!sec || sec.items.length === 0) return  // tanpa bagian atau tanpa butir: tidak ada yang disimpan
    // Daftar yang dibuka kalimat umum ("Kami mencari ...:") hanya dipakai bila butirnya memang tampak seperti nama posisi.
    const roleish = sec.items.filter((t) => ROLE_WORD_RE.test(t)).length
    if (!sec.explicit && roleish * 2 < sec.items.length) return  // bagian tanpa judul eksplisit dan kurang dari separuh butirnya berupa jabatan: abaikan
    if (push(sec.items)) full = true  // simpan butir; bila penuh, tandai
  }
  // Buka bagian baru (bagian lama ditutup lebih dulu)
  const open = (explicit: boolean): void => {
    // Tutup bagian sebelumnya
    flush()
    // Bagian baru
    state.section = { explicit, justOpened: true, plainRun: false, items: [] }
  }
  // Loop utama per baris. Urutan keputusan per baris: (a) jika di dalam bagian daftar dan baris
  // layak jadi butir: masukkan sebagai butir (butir bernomor/bullet/emoji, atau baris polos tepat
  // sesudah header); (b) baris promosi saja -> buka bagian; (c) baris header posisi -> buka bagian
  // dan ambil posisi sebaris; (d) baris pembuka berakhiran ":" -> buka bagian; (e) kata akhir bagian
  // -> tutup bagian; (f) selainnya hanya menurunkan penanda "baru dibuka".
  for (const line of lines) {
    if (full) break  // berhenti bila jumlah sudah penuh
    // Teks baris
    const t = line.text
    // Baris diawali penanda daftar
    const listMarker = LIST_MARKER_RE.test(line.raw)
    // Baris diawali emoji
    const emojiMarker = !listMarker && EMOJI_MARKER_RE.test(line.raw)
    // Baris boleh jadi butir: bukan kunci-nilai, bukan akhir bagian, bukan promosi, bukan tautan
    const canBeItem = !line.kv && !ROLE_SECTION_END_RE.test(t) && !isPromoOnlyLine(t) && !URL_OR_EMAIL_RE.test(t)

    // Butir daftar di dalam bagian posisi didahulukan, supaya butir "Hiring Manager" tidak dianggap header.
    const sec = state.section
    if (sec && canBeItem) {  // ada bagian terbuka dan baris boleh jadi butir
      if (listMarker || (emojiMarker && ROLE_WORD_RE.test(t))) {  // baris berpenanda daftar, atau berpenanda emoji dan mengandung kata jabatan
        // Buang sufiks jenis ikatan kerja dari butir
        const title = stripEmploymentSuffix(t)
        if (title.length >= 3 && title.length <= 80) sec.items.push(title)  // panjang wajar: simpan
        // Bagian tak lagi baru
        sec.justOpened = false
        // Bukan lagi rangkaian polos
        sec.plainRun = false
        continue  // lanjut ke baris berikutnya
      }
      if ((sec.justOpened || (sec.plainRun && wordCount(t) <= 5)) && !emojiMarker && looksLikeRoleLine(line)) {  // butir polos tanpa penanda: boleh bila bagian baru dibuka atau rangkaian polos berlanjut
        // Simpan butir
        sec.items.push(stripEmploymentSuffix(t))
        // Bagian tak lagi baru
        sec.justOpened = false
        // Mulai rangkaian polos
        sec.plainRun = true
        continue  // lanjut ke baris berikutnya
      }
      // Daftar umum berakhir di baris biasa pertama sesudah butirnya.
      if (!sec.explicit && sec.items.length > 0 && !emojiMarker) flush()
    }

    if (isPromoOnlyLine(t)) {  // baris murni promosi (misal "We're hiring"): buka bagian eksplisit
      // Buka bagian baru
      open(true)
      continue  // lanjut
    }
    if (ROLE_HEADER_RE.test(t)) {  // baris pembuka bagian peran ("Posisi:", "Dibutuhkan")
      // Buka bagian eksplisit
      open(true)
      // `t.replace(ROLE_HEADER_RE, '')` membuang kata header dari awal baris; `rest` = sisanya.
      const rest = t.replace(ROLE_HEADER_RE, '')
      // "WE'RE HIRING! Join X as Y": tanda seru menutup header, sisanya bukan daftar posisi.
      // Nilai sebaris sesudah header: kosong bila diawali tanda seru/tanya/titik; selain itu
      // dibersihkan dari tanda pemisah di depan dan frasa promosi.
      let inline = /^\s*[!?.]/.test(rest) ? '' : stripLeadingPromo(rest.replace(/^\s*[:：\-–—]?\s*/, '').trim())
      if (!/[\p{L}\p{N}]/u.test(inline) || /^(?:di|at|untuk|for|yang|dengan|with|pt|cv)\b/i.test(inline) || /[:：]\s*$/.test(inline)) inline = ''  // isi tidak bermakna: kosongkan
      // "LOWONGAN KERJA - Studio Kreasi": sesudah tanda hubung, tanpa kata jabatan, yang menyusul adalah nama perusahaan.
      else if (/^(?:lowongan|we)/i.test(t) && /^\s*[-–—|]/.test(rest) && !ROLE_WORD_RE.test(inline)) inline = ''
      if (inline) {  // ada isi di baris yang sama
        // Bagian tak lagi baru
        if (state.section) state.section.justOpened = false
        // Pecah isi menjadi jabatan
        if (push(splitRoleList(inline))) full = true
      }
      continue  // lanjut
    }
    if (!line.kv && INTRO_LINE_RE.test(t) && (INTRO_EXPLICIT_RE.test(t) || INTRO_GENERIC_RE.test(t))) {  // baris pembuka daftar yang diakhiri titik dua
      // Buka bagian; eksplisit bila ada kata posisi
      open(INTRO_EXPLICIT_RE.test(t))
      continue  // lanjut
    }
    if (ROLE_SECTION_END_RE.test(t)) {  // baris akhir bagian (kualifikasi, lokasi, dan sebagainya)
      // Tutup bagian
      flush()
      continue  // lanjut
    }
    if (state.section) {  // baris biasa di dalam bagian
      // Bagian tak lagi baru
      state.section.justOpened = false
      // Rangkaian polos berhenti
      state.section.plainRun = false
    }
  }
  // Tutup bagian terakhir
  flush()
  // `[...new Set(roles)]` = buang duplikat sambil mempertahankan urutan.
  const fromHeaders = [...new Set(roles)]
  if (fromHeaders.length > 0) return fromHeaders.slice(0, max)  // ada jabatan dari judul bagian: pakai itu

  // STATUS UAT-015: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/off-portal-extract.test.ts) | E2E BELUM
  // 1b. Baris pertama berbentuk judul halaman portal: "Applied AI Engineer - BJAK", "Applied AI Engineer @ BJAK",
  //     "Data Analyst at Acme" (UAT-015, teks lowongan Ashby Bjak 3 Des 2026). Tanpa ini kalimat badan
  //     "We are looking for applied AI engineers to build ..." di langkah 2 dipakai sebagai judul.
  const headline = lines.find((l) => l.text.trim().length > 0)
  // `lines.find(...)` = baris pertama yang tidak kosong (undefined bila tidak ada).
  if (headline && !headline.kv && !URL_OR_EMAIL_RE.test(headline.text)) {
    // Regex judul-portal: `^(.{3,80}?)` judul (grup 1, selazy mungkin), `\s+(?:[-–—|@]|at)\s+`
    // pemisah (tanda hubung/pipa/@ atau kata "at"), `(\S.{0,60})$` sisa (perusahaan, grup 2).
    // `m?.[1].trim() ?? ''`: bila tidak cocok, judul kosong.
    const m = /^(.{3,80}?)\s+(?:[-–—|@]|at)\s+(\S.{0,60})$/i.exec(headline.text.trim())
    // Jabatan
    const role = m?.[1].trim() ?? ''
    if (role && ROLE_WORD_RE.test(role) && wordCount(role) <= 8 && !NON_TITLE_LINE_RE.test(role) && !/^(?:pt|cv)(?:\.|\s)/i.test(role)) {  // punya kata jabatan, tidak terlalu panjang, bukan judul bukan-jabatan dan bukan nama PT atau CV
      // Pakai baris pertama sebagai jabatan
      return [stripEmploymentSuffix(role)]
    }
  }

  // 2. Kalimat umum: "X is hiring a Backend Engineer", "membuka lowongan Data Analyst", "mencari Staff Admin".
  // Strategi 2: setiap baris dicoba lewat rolesFromPhrase; baris pertama yang menghasilkan posisi menang.
  // Cari jabatan dari kalimat
  for (const line of lines) {
    // Jabatan dari satu kalimat
    const found = rolesFromPhrase(line.text)
    if (found.length > 0) return [...new Set(found)].slice(0, max)  // ada hasil: kembalikan
  }

  // 3. Cadangan: baris pertama yang masuk akal sebagai judul (bukan nama perusahaan, akun, kunci lain, atau ajakan).
  // Strategi 3: cadangan. Baris dilewati bila: terlalu pendek/panjang, URL/email, pasangan kunci,
  // promo, hashtag/mention, baris keterangan, kalimat "X is hiring", berawalan PT/CV, sapaan,
  // lebih dari 10 kata, atau tanpa kata jabatan.
  // Cari baris yang berdiri sendiri sebagai judul
  for (const line of lines) {
    // Teks baris
    const t = line.text
    if (t.length < 3 || t.length > 90 || URL_OR_EMAIL_RE.test(t)) continue  // terlalu pendek, panjang, atau mengandung tautan: lewati
    if (line.kv || isPromoOnlyLine(t)) continue  // baris kunci-nilai atau promosi: lewati
    if (/^#/.test(t) || /^@/.test(t) || /(?:^|\s)@\w+/.test(t)) continue  // tagar atau sebutan akun: lewati
    if (NON_TITLE_LINE_RE.test(t) || ROLE_SECTION_END_RE.test(t)) continue  // baris bukan judul atau akhir bagian: lewati
    if (/\b(?:is|are|sedang|lagi)\s+(?:now\s+)?hiring\b|\bhiring!*$|\bmembuka\b|\bmerekrut\b/i.test(t)) continue  // kalimat "sedang hiring": lewati
    if (/^(?:pt|cv)(?:\.|\s)/i.test(t)) continue  // nama PT atau CV: lewati
    if (GREETING_LINE_RE.test(t) || wordCount(t) > 10) continue  // sapaan atau terlalu banyak kata: lewati
    // Tanpa kata jabatan, baris pertama bisa saja bukan nama posisi. Lebih jujur ditandai "belum terbaca".
    if (!ROLE_WORD_RE.test(t) || /^(?:we(?:'|’)?re|we are)\s+hiring\b/i.test(t)) continue
    // Baris ini dipakai sebagai jabatan
    return [t]
  }
  // Tidak ada yang ditemukan: pakai judul pengganti
  return [OFF_PORTAL_TITLE_PLACEHOLDER]
}

// ---------------------------------------------------------------------------------------------------------------------
// Perusahaan
// ---------------------------------------------------------------------------------------------------------------------

// (Penjelasan) isCvSendingLine: "CV" juga bisa awalan badan usaha ("CV Maju Jaya"), jadi baris
// diperlakukan sebagai perintah mengirim CV hanya bila berbentuk "CV dan/atau/ke/lamaran/
// terbaru/&..." atau memuat '@' atau kata "kirim".
/**
 * "CV" juga bentuk badan usaha (CV Maju Jaya), jadi baris berawalan CV hanya ditolak
 * bila isinya perintah mengirim CV/resume ("CV dan portofolio ke x@y.com").
 */
function isCvSendingLine(line: string): boolean {
  if (/^\s*cv\.?\s*(?:(?:dan|atau|ke|lamaran|terbaru)\b|&)/i.test(line)) return true  // baris "CV dan ..." atau "CV ke ...": instruksi mengirim CV
  // Email atau kata kirim juga menandakan instruksi mengirim CV
  return /@/.test(line) || /\bkirim/i.test(line)
}

// Kata/ungkapan yang bukan nama perusahaan (kata ganti, kata umum): dipakai validCompanyName.
const COMPANY_STOPWORDS =
  /^(?:we|our|us|kami|kita|they|who|company|perusahaan|tim|team|the|a|an|saya|aku|kamu|anda|you|i|this|ini|itu|dia|di|at|hiring|jobs?|lowongan|info|loker|urgent|hello|halo|hi)$/i  // kata yang bukan nama perusahaan (kata ganti, sapaan, kata hiring dan lowongan)

// (Penjelasan) cutCompanyTail: bersihkan label dalam kurung; potong di URL/email pertama
// (`split(...)[0]` = ambil bagian sebelum pemisah pertama); potong di kata kerja rekrutmen
// ("membuka", "mencari", "is hiring", ...); potong di pemisah (" - ", koma, titik-koma,
// "| ", atau titik diikuti huruf kapital); lalu rapikan dengan tidy().
function cutCompanyTail(raw: string): string {
  // Label dalam kurung ("(FIKTIF, untuk uji)", "(Yogyakarta)", "(Hybrid)") bukan bagian nama perusahaan.
  let s = stripParentheticals(raw.trim())
  s = s.split(URL_OR_EMAIL_RE)[0]  // ambil bagian sebelum tautan atau email
  s = s.split(/\s+(?:membuka|sedang|lagi|mencari|merekrut|membutuhkan|butuh|dibutuhkan|menerima|is\s+hiring|are\s+hiring|hiring|open|kirim|buka)\b/i)[0]  // potong di kata kerja (membuka, mencari, hiring, kirim)
  s = s.split(/\s+[-–—|•]\s+|[,;|]\s+|\.\s+(?=[A-Z])/)[0]  // potong di tanda pemisah
  // Rapikan hasil
  return tidy(s)
}

// Mengambil deretan kata berhuruf kapital di awal teks (maksimal 5 kata, boleh "&", angka,
// apostrof). Regex: `^([A-Z0-9][\w&.'’-]*(?:\s+(?:[A-Z0-9][\w&.'’-]*|&)){0,4})`.
// Hasil hanya dikembalikan bila lolos validCompanyName; selain itu null.
function leadingCapitalizedName(chunk: string): string | null {
  // Ambil rangkaian kata berhuruf kapital di awal
  const m = chunk.trim().match(/^([A-Z0-9][\w&.'’-]*(?:\s+(?:[A-Z0-9][\w&.'’-]*|&)){0,4})/)
  if (!m) return null  // tidak ada: gagal
  // Rapikan nama
  const name = tidy(m[1])
  // Nama valid, atau null
  return validCompanyName(name) ? name : null
}

/**
 * Memeriksa apakah sebuah string layak menjadi nama perusahaan. Dipakai juga oleh
 * off-portal-ai.service.ts untuk memvalidasi jawaban AI.
 *
 * Langkah: panjang 2-60 karakter; bukan URL/email; maksimal 6 kata; kata pertama dan seluruh
 * nama bukan stopword (kami, we, hiring, lowongan, ...); setelah membuang kata area (kota,
 * kabupaten, utara, selatan, ...) tidak boleh sama dengan nama kota di KNOWN_CITIES
 * ("di Surabaya" bukan perusahaan); dan harus mengandung huruf Latin.
 * @returns true bila layak.
 */
export function validCompanyName(name: string): boolean {
  if (name.length < 2 || name.length > 60) return false  // terlalu pendek atau panjang
  if (URL_OR_EMAIL_RE.test(name)) return false  // mengandung tautan atau email
  if (wordCount(name) > 6) return false  // lebih dari 6 kata
  // `.replace(/['’].*$/, '')` membuang apostrof dan sisanya ("We're" -> "We") agar singkatan tertangkap stopword.
  const first = name.split(/\s+/)[0].replace(/['’].*$/, '')
  if (COMPANY_STOPWORDS.test(name) || COMPANY_STOPWORDS.test(first)) return false  // kata kunci atau kata pertama masuk daftar kata yang bukan nama
  // "lowongan di Surabaya" atau "di Jakarta Selatan" menyebut kota, bukan perusahaan.
  const withoutArea = name.replace(/\b(?:kota|kabupaten|kab\.?|raya|pusat|utara|selatan|barat|timur|tengah)\b/gi, ' ').replace(/\s+/g, ' ').trim()
  if (!withoutArea || KNOWN_CITIES.some((c) => c.toLowerCase() === withoutArea.toLowerCase())) return false  // hanya nama kota atau wilayah: bukan perusahaan
  // Harus memuat huruf
  return /[A-Za-z]/.test(name)
}

// Regex nama perusahaan dari mention/kalimat:
// HANDLE_LINE_RE: baris seperti "@acme", "Kraken / @Krak": opsional nama + "/" atau "|"
// (grup 1), lalu "@handle" 2-30 karakter (grup 2), lalu akhir baris atau pemisah atau kata kerja rekrutmen.
// HANDLE_HIRING_RE: "@acme is hiring" (lookbehind `(?<![\w.])` agar bukan bagian email).
// NAME_HIRING_RE: "Acme is hiring ...", "Acme membuka ...", "Acme mencari ..." (nama = grup 1).
// NAME_AFTER_RE: "hiring at X", "lowongan (kerja) di X", "bergabung dengan/di/bersama X", "join X",
// "kerja di X", "karir di X" (nama = grup 1). NAME_AFTER_WANTED_RE: "dicari/dibutuhkan ... di X".
// PROMO_NAME_HEADER_RE: "OPEN RECRUITMENT — Nama Perusahaan": header promosi + pemisah + nama (grup 1).
const HANDLE_LINE_RE =
  /^(?:(.{2,40}?)\s*[\/|]\s*)?@([A-Za-z0-9_]{2,30})(?=\s*$|\s*[-–—:|(]|\s+(?:is|are|sedang|lagi|membuka|buka|hiring|merekrut)\b)/i  // pola baris "Nama / @akun" yang diikuti keterangan
const HANDLE_HIRING_RE = /(?<![\w.])@([A-Za-z0-9_]{2,30})\s+(?:is|are|sedang|lagi|membuka|buka|hiring|merekrut)\b/i  // pola "@akun sedang hiring"
// Pola "Nama sedang hiring"
const NAME_HIRING_RE =
  /^(.{2,45}?)\s+(?:(?:is|are|sedang|lagi)\s+(?:now\s+)?)?(?:hiring|membuka|merekrut|mencari|membutuhkan|buka\s+lowongan)\b/i  // pola "Nama is hiring" atau "Nama membuka lowongan"
// Pola "hiring at X", "lowongan di X", "bergabung dengan X"
const NAME_AFTER_RE =
  /(?:hiring\s+at|lowongan(?:\s+kerja)?\s+di|bergabung\s+(?:dengan|di|bersama)|join(?:ing)?|kerja\s+di|karir\s+di)\s+(.{2,50})/i  // pola "hiring at X", "lowongan di X", "bergabung dengan X"
// "Dicari cepat! Staff Admin & Kasir di Kopi Ruang Kerja": nama tempat sesudah "di" pada kalimat "dicari/dibutuhkan".
const NAME_AFTER_WANTED_RE = /\b(?:dicari|dibutuhkan)\b[^\n]*?\s+di\s+(.{2,50})/i
// "OPEN RECRUITMENT — Studio Kreasi Harmoni": header promosi yang diikuti nama perusahaan.
const PROMO_NAME_HEADER_RE =
  /^(?:open\s+recruitment|open\s+hiring|lowongan\s+kerja|info\s+loker|loker|job\s+vacanc(?:y|ies)|vacanc(?:y|ies)|rekrutmen|recruitment|kesempatan\s+(?:karir|karier|kerja)|careers?|karir|karier)\s*[-–—|:•]\s*(.+)$/i  // pola judul promosi yang diikuti nama perusahaan

// Host yang TIDAK pernah menunjukkan nama perusahaan (pemendek tautan, formulir,
// pesan, media sosial, penyedia dokumen/kode). companyFromUrl mengembalikan null untuk host ini.
const GENERIC_URL_HOSTS = [
  'forms.gle',  // Google Forms
  'google.com',  // Google
  'bit.ly',  // bit.ly
  'tinyurl.com',  // tinyurl
  's.id',  // s.id
  'cutt.ly',  // cutt.ly
  'rebrand.ly',  // rebrand.ly
  'shorturl.at',  // shorturl
  'wa.me',  // WhatsApp
  'whatsapp.com',  // WhatsApp
  't.me',  // Telegram
  'telegram.me',  // Telegram
  'linktr.ee',  // Linktree
  'typeform.com',  // Typeform
  'tally.so',  // Tally
  'airtable.com',  // Airtable
  'canva.com',  // Canva
  'lnkd.in',  // LinkedIn pendek
  'linkedin.com',  // LinkedIn
  't.co',  // pemendek t.co
  'notion.so',  // Notion
  'github.com',  // GitHub
  'medium.com',  // Medium
]
// Situs ATS (sistem pelacak pelamar) yang nama perusahaannya ada di SEGMEN PERTAMA JALUR,
// mis. "boards.greenhouse.io/acme/jobs/1" -> "Acme".
const PATH_SLUG_HOSTS = [
  'greenhouse.io',  // Greenhouse: nama perusahaan di segmen pertama path
  'lever.co',  // Lever
  'ashbyhq.com',  // Ashby
  'workable.com',  // Workable
  'smartrecruiters.com',  // SmartRecruiters
  'careers-page.com', // STATUS REQ-059: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/apply-channel-req059.test.ts) | E2E BELUM
  'jobvite.com',  // Jobvite
  'rippling.com',  // Rippling
  'gem.com',  // Gem
  'dover.com',  // Dover
  'wellfound.com',  // Wellfound
]
// Situs yang nama perusahaannya ada di SUBDOMAIN, mis. "acme.breezy.hr" -> "Acme".
const SUBDOMAIN_NAME_HOSTS = [
  'notion.site',  // Notion Site: nama perusahaan di subdomain
  'breezy.hr',  // Breezy
  'recruitee.com',  // Recruitee
  'bamboohr.com',  // BambooHR
  'myworkdayjobs.com',  // Workday
  'teamtailor.com',  // Teamtailor
  'freshteam.com',  // Freshteam
  'personio.de',  // Personio
  'personio.com',  // Personio
  'pinpointhq.com',  // Pinpoint
  'jobs.workable.com',  // Workable
]
// Akhiran domain dua bagian (co.id, ac.id, co.uk, ...). Untuk "acme.co.id" nama dasar
// diambil SEBELUM "co.id", bukan "co".
const TWO_PART_SUFFIXES = new Set(['co.id', 'or.id', 'ac.id', 'go.id', 'web.id', 'sch.id', 'my.id', 'co.uk', 'com.au', 'co.jp', 'com.sg', 'co.nz', 'com.my'])
// Label umum di depan domain ("www", "careers", "jobs", ...) yang bukan nama perusahaan.
const NAME_PREFIX_LABELS = new Set(['www', 'careers', 'career', 'jobs', 'job', 'apply', 'hiring', 'work', 'join', 'talent', 'recruit', 'karir', 'lowongan'])

// (Penjelasan) prettifySlug: ubah slug jadi nama enak dibaca. Langkah: decodeURIComponent
// (melempar galat bila kodenya rusak; ditangkap oleh try/catch di companyFromUrl); buang
// akhiran seperti ".com"; ganti "-" dan "_" dengan spasi; tolak bila 2-40 karakter dilanggar
// atau tanpa huruf; huruf pertama tiap kata dijadikan kapital (`\b[a-z]` = huruf kecil di awal kata).
function prettifySlug(slug: string): string | null {
  // Urai kode tautan jika berformat persen
  const cleaned = decodeURIComponent(slug)
    .replace(/\.(?:com|io|co|org|net|ai|xyz|fi|app|dev)$/i, '')  // buang akhiran domain
    .replace(/[-_]+/g, ' ')  // ganti garis bawah dan strip dengan spasi
    .trim()  // buang spasi di ujung
  if (cleaned.length < 2 || cleaned.length > 40 || !/[a-z]/i.test(cleaned)) return null  // terlalu pendek atau panjang atau tanpa huruf: gagal
  // Awali setiap kata dengan huruf besar
  return cleaned.replace(/\b[a-z]/g, (c) => c.toUpperCase())
}

/** Cadangan terakhir: nama perusahaan dari tautan lamaran (slug ATS, subdomain situs karier, atau domain situsnya). */
export function companyFromUrl(rawUrl: string | null | undefined): string | null {
  // Langkah: normalkan URL; ambil host (tanpa www); tolak host umum atau URL media sosial;
  // untuk ATS berbasis jalur -> segmen jalur pertama; untuk host bernama-subdomain -> label
  // pertama; selain itu -> label domain tepat sebelum akhiran (akhiran dua bagian seperti
  // co.id dikenali). Hasil dibuat enak dibaca oleh prettifySlug; null bila tidak ada petunjuk.
  const safe = sanitizeHttpUrl(rawUrl)
  if (!safe) return null  // tautan tidak aman: tidak ada nama
  try {  // coba urai tautan
    // Objek URL
    const u = new URL(safe)
    // Host tanpa awalan www
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (hostMatchesDomain(host, GENERIC_URL_HOSTS) || detectSocialPostPlatform(safe)) return null  // host layanan umum atau media sosial: tidak ada nama
    // Pecahan label host
    const labels = host.split('.')
    if (hostMatchesDomain(host, PATH_SLUG_HOSTS)) {  // host papan karir yang menaruh nama di path
      // Segmen pertama path
      const slug = u.pathname.split('/').filter(Boolean)[0]
      return slug ? prettifySlug(slug) : null  // ada segmen: rapikan; kalau tidak, null
    }
    if (hostMatchesDomain(host, SUBDOMAIN_NAME_HOSTS)) {  // host yang menaruh nama di subdomain
      // Subdomain
      const sub = labels[0]
      return sub && !NAME_PREFIX_LABELS.has(sub) ? prettifySlug(sub) : null  // subdomain bukan awalan umum: rapikan
    }
    // Dua label terakhir
    const tail2 = labels.slice(-2).join('.')
    // Panjang akhiran domain (co.id dihitung dua label)
    const suffixLen = TWO_PART_SUFFIXES.has(tail2) ? 2 : 1
    // Label nama domain
    const base = labels[labels.length - suffixLen - 1]
    if (!base || NAME_PREFIX_LABELS.has(base) || base.length < 2) return null  // tidak ada nama atau awalan umum: gagal
    // Rapikan nama domain jadi nama perusahaan
    return prettifySlug(base)
  } catch {  // URL tidak valid
    // Tidak ada nama
    return null
  }
}

// Hasil pembacaan perusahaan: nama dan dari mana nama itu diperoleh (lihat ExtractedCompanySource).
export interface ExtractedCompany {
  name: string  // nama perusahaan
  source: ExtractedCompanySource  // asal nama: hint, label, handle, phrase, url, atau fallback
}

/**
 * Membaca nama perusahaan dari caption. Berurutan, yang pertama berhasil menang:
 * hint dari pengguna -> label eksplisit ("Perusahaan:", awalan PT/CV) -> "PT Nama" di tengah
 * kalimat -> header promosi + nama -> akun media sosial (@akun) -> kalimat ("X is hiring",
 * "lowongan di X") -> nama dari tautan lamaran -> placeholder.
 *
 * @param lines Baris caption (hasil splitCaptionLines).
 * @param opts  `hint` petunjuk dari pengguna, `applyUrl` tautan lamaran (untuk langkah terakhir).
 * @returns { name, source } (source menunjukkan jalur yang berhasil; 'fallback' = tidak terbaca).
 * Kalau diubah: urutan jalur memengaruhi prioritas. Contoh: memindahkan jalur URL ke
 * depan membuat nama dari domain mengalahkan nama yang tertulis jelas di teks.
 */
export function extractCompanyName(lines: CaptionLine[], opts: { hint?: string; applyUrl?: string | null } = {}): ExtractedCompany {
  if (opts.hint && opts.hint.trim()) return { name: opts.hint.trim().slice(0, 200), source: 'hint' }  // petunjuk dari pengguna dipakai langsung

  // 1. Label eksplisit: "Perusahaan: X", "Company: X", atau awalan badan usaha PT/CV.
  for (const line of lines) {
    if (line.kv?.group === 'company' && line.kv.value) {  // baris berlabel "company:" atau "perusahaan:"
      // Potong keterangan sesudah nama
      const name = cutCompanyTail(line.kv.value)
      if (name.length >= 2) return { name: name.slice(0, 200), source: 'label' }  // nama cukup panjang: pakai
      // Lewati baris ini
      continue
    }
    // Regex awalan badan usaha: `^(pt|cv)` (grup 1), `(\.?)` titik opsional (grup 2), `(?=[\s:\-]|$)`
    // lookahead: harus diikuti spasi/titik dua/tanda hubung/akhir teks, `\s*[:\-]?\s*` pemisah
    // opsional, `(.+)$` sisa nama (grup 3). Flag i = abaikan kapital.
    // Cari pola "PT ..." atau "CV ..." di awal baris
    const m = line.text.match(/^(pt|cv)(\.?)(?=[\s:\-]|$)\s*[:\-]?\s*(.+)$/i)
    if (!m) continue  // tidak cocok: lewati
    // "CV" bisa berarti curriculum vitae: baris perintah kirim CV dilewati.
    if (m[1].toLowerCase() === 'cv' && isCvSendingLine(line.text)) continue  // "CV" yang ternyata instruksi kirim CV: lewati
    // Nama sesudah PT atau CV
    const rest = cutCompanyTail(m[3])
    if (rest.length >= 2) return { name: `${m[1]}${m[2]} ${rest}`.slice(0, 200), source: 'label' }  // nama cukup panjang: pakai dengan awalannya
  }

  // 1b. "PT Nama Perusahaan" di tengah kalimat: "Hi guys, PT Kreasi Nusantara lagi buka lowongan ...". Hanya PT bergaya huruf besar.
  // Cari "PT Nama" di tengah kalimat
  for (const line of lines) {
    if (line.kv) continue  // baris kunci-nilai: lewati
    // Regex: `(?<![\w.])` (lookbehind: tidak didahului huruf/angka/titik) + "PT" kapital + titik opsional
    // + 1 sampai 4 kata berawalan huruf kapital. Tanpa flag i, jadi hanya "PT" huruf besar.
    // Pola PT diikuti kata berhuruf kapital
    const m = line.text.match(/(?<![\w.])PT\.?\s+([A-Z][\w&'’-]*(?:\s+[A-Z][\w&'’-]*){0,3})/)
    if (m && validCompanyName(m[1])) return { name: `PT ${m[1]}`, source: 'label' }  // nama valid: pakai
  }

  // 1c. Header promosi diikuti nama: "OPEN RECRUITMENT — Studio Kreasi Harmoni (label)". Kata jabatan berarti itu posisi, bukan perusahaan.
  // Cari judul promosi yang diikuti nama perusahaan
  for (const line of lines) {
    if (line.kv) continue  // baris kunci-nilai: lewati
    // Cocokkan pola judul promosi
    const m = line.text.match(PROMO_NAME_HEADER_RE)
    if (!m) continue  // tidak cocok: lewati
    // Rapikan nama
    const name = cutCompanyTail(m[1])
    if (name.length >= 2 && validCompanyName(name) && !ROLE_WORD_RE.test(name)) return { name: name.slice(0, 200), source: 'phrase' }  // nama valid dan bukan jabatan: pakai
  }

  // 2. Akun media sosial: "10. @AnodosFinance", "18. Kraken / @Krak", "@acme is hiring".
  // Cari nama akun media sosial
  for (const line of lines) {
    // `HANDLE_LINE_RE` menangani "@akun" atau "Nama / @akun". Bila ada label sebelum '/' yang
    // valid sebagai nama perusahaan, label dipakai; kalau tidak, nama akun (tanpa '@').
    // Pola "Nama / @akun"
    const handleLine = line.text.match(HANDLE_LINE_RE)
    if (handleLine) {  // cocok
      // Nama di depan akun
      const label = handleLine[1] ? tidy(handleLine[1]) : ''
      if (label && validCompanyName(label)) return { name: label, source: 'handle' }  // nama valid: pakai
      // Kalau tidak, pakai nama akunnya
      return { name: handleLine[2], source: 'handle' }
    }
    // Pola "@akun sedang hiring"
    const hiring = line.text.match(HANDLE_HIRING_RE)
    if (hiring) return { name: hiring[1], source: 'handle' }  // cocok: pakai nama akun
  }

  // 3. Kalimat: "Acme Corp is hiring ...", "PT Maju membuka lowongan ...", "hiring at Acme", "lowongan di Acme".
  // Cari kalimat "Nama sedang hiring"
  for (const line of lines) {
    if (line.kv) continue  // baris kunci-nilai: lewati
    if (isPromoOnlyLine(line.text)) continue  // murni promosi: lewati
    // Pola "Nama is hiring"
    const lead = line.text.match(NAME_HIRING_RE)
    if (lead) {  // cocok
      // Ambil rangkaian kata berhuruf kapital di awal
      const name = leadingCapitalizedName(stripParentheticals(lead[1]))
      if (name && name === tidy(stripParentheticals(lead[1]))) return { name, source: 'phrase' }  // hanya bila seluruh bagian itu adalah nama
    }
    // `a ?? b`: coba pola pertama, bila tidak cocok (null) coba pola "dicari/dibutuhkan ... di X".
    const after = line.text.match(NAME_AFTER_RE) ?? line.text.match(NAME_AFTER_WANTED_RE)
    if (after) {  // kalimat "hiring at X" atau "dicari di X"
      // Nama berhuruf kapital sesudah kata penunjuk
      const name = leadingCapitalizedName(after[1])
      if (name) return { name, source: 'phrase' }  // ada: pakai
    }
  }

  // 4. Nama dari tautan lamaran.
  // Cadangan: nama dari tautan melamar
  const fromUrl = companyFromUrl(opts.applyUrl)
  if (fromUrl) return { name: fromUrl, source: 'url' }  // ada nama dari tautan: pakai
  // Tidak ada yang ditemukan: teks pengganti
  return { name: OFF_PORTAL_COMPANY_PLACEHOLDER, source: 'fallback' }
}

// ---------------------------------------------------------------------------------------------------------------------
// Tempelan multi-perusahaan: satu perusahaan per butir bernomor
// ---------------------------------------------------------------------------------------------------------------------

// Satu blok perusahaan: seluruh teks butir bernomor beserta baris lanjutannya.
/**
 * Satu perusahaan dalam tempelan yang memuat banyak perusahaan, mis. utas X
 * "1. @wirexapp - roles: A, B - location: ... - apply: ..." / "2. @KASTxyz - roles: ...". `text` berisi butir bernomornya
 * beserta baris lanjutan ("roles:", "location:", "apply:" di baris berikutnya), tanpa baris pembuka atau penutup tempelan.
 * Setiap blok dibaca sendiri-sendiri, jadi posisi, lokasi, dan tautan satu perusahaan tidak pernah tertempel ke perusahaan lain.
 */
export interface CompanyBlock {
  text: string  // teks blok
}

// Baris bernomor: `^\s*\d{1,3}\s*[.)]\s+(\S.*)$` = nomor 1-3 digit + titik/kurung + isi (grup 1).
const NUMBERED_LINE_RE = /^\s*\d{1,3}\s*[.)]\s+(\S.*)$/
// Beberapa butir "N. @akun" yang tertempel dalam satu baris dipisah dulu. Hanya bentuk "@akun": nama biasa tidak aman dipecah tanpa baris baru.
// Memisahkan beberapa butir "N. @akun" yang tertempel dalam satu baris: titik spasi yang
// DIIKUTI (lookahead) nomor dan @akun. Flag g = semua kemunculan.
const INLINE_BLOCK_BREAK_RE = /\s+(?=\d{1,3}\s*[.)]\s+@[A-Za-z0-9_]{2,30}(?!\w))/g
// "Nama - roles: ..." sebaris: nama 2-60 karakter (grup 1), pemisah, kunci posisi, titik dua.
const ROLE_KEY_INLINE_RE =
  /^(.{2,60}?)\s+[-–—|•·]\s+(?:roles?|open\s+roles?|positions?|open\s+positions?|posisi|jabatan|job\s+titles?|hiring\s+for|openings?|vacanc(?:y|ies))\s*[:：]/i  // pola "Nama - roles: ..." dalam satu baris

// (Penjelasan) companyHeaderKind menentukan apakah satu baris adalah judul blok perusahaan:
// 'handle' bila isinya akun (@akun / "Nama / @akun"); 'named' bila "Nama - roles:" sebaris
// atau nama pendek valid; null bila bukan. Baris "N. Admin" tanpa kunci posisi bisa terbaca
// 'named' di sini, tetapi nanti disaring oleh splitCompanyBlocks (butir bernama wajib punya kunci posisi).
/** 'handle': "N. @akun ..." atau "N. Nama / @akun ...". 'named': "N. Nama - roles: ..." atau "N. Nama" yang disusul baris kunci. */
function companyHeaderKind(line: string): 'handle' | 'named' | null {
  // Cocokkan baris bernomor
  const m = NUMBERED_LINE_RE.exec(line)
  if (!m) return null  // bukan baris bernomor: bukan kepala blok
  // Isi baris tanpa nomor
  const content = m[1].trim()
  if (HANDLE_LINE_RE.test(content)) return 'handle'  // bentuk "Nama / @akun": kepala blok berakun
  // Bentuk "Nama - roles: ..."
  const inline = ROLE_KEY_INLINE_RE.exec(content)
  if (inline) return validCompanyName(tidy(stripParentheticals(inline[1]))) ? 'named' : null  // nama valid: kepala blok bernama
  if (KEY_VALUE_RE.test(content) || URL_OR_EMAIL_RE.test(content) || wordCount(content) > 6) return null  // baris kunci-nilai, tautan, atau terlalu panjang: bukan kepala blok
  // Baris bernomor berisi nama perusahaan saja
  return validCompanyName(tidy(stripParentheticals(content))) ? 'named' : null
}

// (Langkah splitCompanyBlocks) 1. Samakan baris baru, pecah per baris, dan pisahkan butir "N. @akun"
// yang menyatu dalam satu baris. 2. Tandai tiap baris dengan jenis judulnya (companyHeaderKind);
// kurang dari 2 judul -> null. 3. Kelompokkan baris ke blok: judul memulai blok baru; baris
// sebelum judul pertama diabaikan; teks bebas sesudah baris kosong (penutup tempelan) mengakhiri
// blok. 4. Pertahankan blok 'handle', atau blok 'named' yang punya kunci posisi; wajib minimal 2
// blok sah dan minimal satu punya kunci posisi; selain itu null.
/**
 * Pecah tempelan menjadi blok perusahaan, atau null bila bukan tempelan multi-perusahaan (kurang dari dua blok, atau tidak
 * ada satu pun blok yang memuat kunci posisi). Daftar posisi bernomor biasa ("1. Admin", "2. Kasir") tidak pernah
 * dianggap blok perusahaan: butir bernama tanpa akun hanya sah bila blok-nya memuat "roles:" / "posisi:" sendiri.
 */
export function splitCompanyBlocks(text: string): CompanyBlock[] | null {
  // `flatMap` = map lalu ratakan: tiap baris bisa menjadi beberapa baris setelah dipecah.
  const lines = text
    .replace(/\r\n?/g, '\n')  // samakan akhir baris
    .split('\n')  // pecah per baris
    .flatMap((l) => l.replace(INLINE_BLOCK_BREAK_RE, '\n').split('\n'))  // pecah juga bila beberapa kepala blok menempel dalam satu baris
  // Jenis kepala blok tiap baris
  const kinds = lines.map(companyHeaderKind)
  if (kinds.filter(Boolean).length < 2) return null  // kurang dari dua kepala blok: bukan daftar perusahaan

  // `blocks` menampung blok; `current` menunjuk blok yang sedang diisi (diubah di dalam callback forEach).
  const blocks: Array<{ kind: 'handle' | 'named'; lines: string[] }> = []
  // Blok yang sedang dikumpulkan
  let current: { kind: 'handle' | 'named'; lines: string[] } | null = null
  // Sudah melewati baris kosong
  let afterBlank = false
  // Telusuri baris
  lines.forEach((line, i) => {
    // Jenis kepala blok baris ini
    const kind = kinds[i]
    if (kind) {  // baris ini kepala blok baru
      // Mulai blok
      current = { kind, lines: [line] }
      // Simpan blok
      blocks.push(current)
      // Reset penanda baris kosong
      afterBlank = false
      // Lanjut
      // Lanjut ke baris berikutnya
      return
    }
    if (!current) return // pembuka tempelan ("23 CRYPTO CARD PROJECTS...") bukan bagian blok mana pun
    if (!line.trim()) {  // baris kosong
      // Catat baris kosong
      afterBlank = true
      // Lanjut
      return
    }
    // Teks bebas sesudah baris kosong (penutup, ajakan mengikuti akun) bukan lanjutan blok.
    if (afterBlank && !splitCaptionLines(line).some((l) => l.kv)) {
      // Baris baru setelah baris kosong yang bukan kunci-nilai: blok selesai
      current = null
      // Lanjut
      return
    }
    // Baris menjadi bagian blok
    current.lines.push(line)
  })

  // `hasRoleKey`: apakah blok memuat baris "roles:/posisi:/..." berisi nilai.
  const hasRoleKey = (b: { lines: string[] }): boolean =>
    splitCaptionLines(b.lines.join('\n')).some((l) => l.kv?.group === 'role' && l.kv.value.length > 0)  // blok punya kunci peran berisi nilai
  // Blok sah: berakun, atau punya kunci peran
  const valid = blocks.filter((b) => b.kind === 'handle' || hasRoleKey(b))
  if (valid.length < 2 || !valid.some(hasRoleKey)) return null  // kurang dari dua blok sah, atau tidak ada yang berkunci peran: bukan daftar
  // Kembalikan teks tiap blok
  return valid.map((b) => ({ text: b.lines.join('\n').trim() }))
}

/**
 * Perusahaan satu blok. Akun atau kalimat di dalam blok didahulukan; nama pada baris butir ("3. Kraken - roles: ...")
 * dipakai sebelum nama yang ditebak dari domain tautan, supaya "N. Perusahaan" tanpa akun tetap punya perusahaannya sendiri.
 */
export function extractBlockCompany(lines: CaptionLine[], applyUrl: string | null): ExtractedCompany {
  // (Penjelasan) extractBlockCompany: pakai extractCompanyName untuk blok itu. Bila hasilnya
  // hanya tebakan dari URL/placeholder, coba nama pada baris judul butir ("3. Kraken - roles: ...")
  // agar blok tanpa akun tetap punya perusahaannya sendiri.
  const found = extractCompanyName(lines, { applyUrl })
  if (found.source === 'label' || found.source === 'handle' || found.source === 'phrase') return found  // sumber nama dari label, akun, atau kalimat: pakai
  // Baris pertama blok
  const head = lines[0]
  if (head && !head.kv) {  // kepala blok bukan kunci-nilai
    // Rapikan nama
    const name = tidy(stripParentheticals(head.text))
    if (validCompanyName(name)) return { name, source: 'label' }  // valid: pakai sebagai nama dari label
  }
  // Kembalikan hasil cadangan
  return found
}

// ---------------------------------------------------------------------------------------------------------------------
// Normalisasi salinan halaman web (X): mention dan tautan dirender sebagai elemen link
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Menyalin caption dari halaman web X memecah teks di setiap mention dan tautan, karena keduanya dirender sebagai elemen
 * link: "1. @wirexapp" menjadi "1. " / "@wirexapp" dan "apply: https://t.co/x" menjadi "apply: " / "https://t.co/x".
 * Salinan juga membawa sisa antarmuka (nama tampilan dan @akun penulis di awal, "Show more", "Translate post", tanggal, hitungan
 * views). Fungsi ini merapikan semuanya sebelum teks dibaca parser lain, supaya salinan terpecah, bentuk rapi, dan bentuk
 * satu baris menghasilkan kandidat yang sama. Teks yang tidak mengandung pola-pola ini dikembalikan persis seperti aslinya.
 */

// Pola waktu posting ala X (Twitter): X_MONTH = nama bulan Inggris/Indonesia (boleh singkatan dan titik);
// X_TIME = "now", "just now", "baru saja", "2h/45m/3d/5 jam/2 hari", "Nov 27", "Nov 27, 2026",
// "27 Nov 2026". Dua tanda garis miring terbalik (`\\s`) karena berada di dalam string JavaScript.
const X_MONTH =
  '(?:jan(?:uary|uari)?|feb(?:ruary|ruari)?|mar(?:ch|et)?|apr(?:il)?|may|mei|jun(?:e|i)?|jul(?:y|i)?|aug(?:ust)?|agu(?:stus)?|agt|sep(?:t|tember)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?|des(?:ember)?)\\.?'  // nama bulan Inggris dan Indonesia
// Waktu posting: "2h", "45m", "now", "Nov 27", "Nov 27, 2026", "27 Nov 2026".
const X_TIME = `(?:now|just\\s+now|baru\\s+saja|\\d{1,2}\\s?(?:s|m|h|d|w|min|mins|hr|hrs|jam|j|mnt|dtk|hari)|${X_MONTH}\\s+\\d{1,2}(?:,?\\s+\\d{4})?|\\d{1,2}\\s+${X_MONTH}(?:,?\\s+\\d{4})?)`
// Regex turunan: X_TIME_ONLY_RE (baris hanya berisi waktu), X_DOT_MARKER_RE (baris berisi titik
// tengah/bullet, boleh diikuti waktu), X_AUTHOR_INLINE_RE ("Nama @akun · 2h" dalam satu baris),
// HANDLE_ONLY_RE (baris hanya "@akun"), BARE_NUMBER_LINE_RE (baris hanya "1." atau "2)").
const X_TIME_ONLY_RE = new RegExp(`^${X_TIME}$`, 'i')
const X_DOT_MARKER_RE = new RegExp(`^[·•]\\s*(?:${X_TIME})?$`, 'i')  // penanda titik tengah dan waktu opsional
const X_AUTHOR_INLINE_RE = new RegExp(`^(?:.{1,60}?\\s+)?@[A-Za-z0-9_]{1,30}\\s*[·•]\\s*${X_TIME}$`, 'i')  // baris penulis: nama, akun, titik tengah, dan waktu
const HANDLE_ONLY_RE = /^@[A-Za-z0-9_]{2,30}$/  // baris berisi hanya akun
const BARE_NUMBER_LINE_RE = /^\d{1,3}\s*[.)]$/  // baris berisi hanya nomor
// Nilai tanpa kata lain: tautan lengkap, domain tanpa skema ("kast.xyz/en/careers"), atau email.
// Nilai tanpa kata lain: tautan lengkap, "www...", domain tanpa skema (mis. "kast.xyz/en/careers"), atau email.
const BARE_LINK_TOKEN_RE =
  /^(?:https?:\/\/\S+|www\.\S+|[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?|[\w.+-]+@[\w-]+\.[\w.-]+)$/i  // tautan, domain, atau email telanjang
// Hitungan interaksi yang berdiri sendiri: "12", "1.2K", "3,456".
// Hitungan interaksi berdiri sendiri: "12", "1.2K", "3,456".
const X_COUNT_RE = /^(?:\d{1,3}(?:[.,]\d{1,3})?\s?[KkMmBb]?|\d{1,3}(?:,\d{3})+)$/
// Kata label statistik X (Inggris dan Indonesia): views, likes, reposts, dilihat, tayangan, suka, ...
const X_STAT_WORDS = 'views?|reposts?|retweets?|quotes?|quote\\s+posts?|likes?|bookmarks?|repl(?:y|ies)|comments?|dilihat|tayangan|suka|balasan|kutipan'
const X_STAT_LABEL_RE = new RegExp(`^(?:${X_STAT_WORDS})$`, 'i')  // label statistik (views, likes, reposts)
// Daftar regex baris "sampah antarmuka" salinan halaman X: tombol ("Show more", "Translate post",
// "Tampilkan selengkapnya"), "Replying to @akun", "12.3K Views", jam + titik tengah, dst.
const X_NOISE_LINE_RES: RegExp[] = [
  // Tombol dan tautan antarmuka X (Inggris dan Indonesia).
  /^(?:…|\.{3})?\s*(?:show\s+(?:more|less|original|this\s+thread|more\s+replies)|see\s+more|translate\s+(?:post|tweet)|translated\s+from\s+.+|post\s+your\s+reply|view\s+(?:post\s+)?(?:engagements|analytics)|read\s+\d[\d.,]*\s?[KkMm]?\s+repl(?:y|ies)|tampilkan\s+(?:selengkapnya|lebih\s+banyak|utas\s+ini)|lihat\s+(?:selengkapnya|terjemahan)|terjemahkan\s+(?:postingan|tweet)|diterjemahkan\s+dari\s+.+|lihat\s+interaksi\s+postingan)$/i,
  /^(?:replying\s+to|membalas)\s+@.+$/i,  // "replying to @akun"
  // "12.3K Views", "45 Likes".
  new RegExp(`^\\d[\\d.,]*\\s?[KkMmBb]?\\s+(?:${X_STAT_WORDS})$`, 'i'),
  // "5:03 PM · Nov 27, 2026 · 12.3K Views" dan "· 12.3K Views".
  /^\d{1,2}:\d{2}(?:\s?[AaPp][Mm])?\s*[·•].+$/,
  /^[·•]\s*\d[\d.,]*\s?[KkMmBb]?\s+(?:views?|dilihat|tayangan)$/i,  // "· 1,2K views"
]

// Apakah satu baris cocok dengan salah satu regex sampah antarmuka (`some` = salah satu cocok).
const isXNoiseLine = (t: string): boolean => X_NOISE_LINE_RES.some((re) => re.test(t))

// Apakah baris tampak seperti nama tampilan (pendek, bukan URL/nomor/kunci-nilai).
function isNameLikeLine(t: string): boolean {
  // Baris seperti nama penulis: pendek, bukan tautan, bukan nomor, bukan kunci-nilai
  return (
    t.length <= 60 &&  // tidak lebih dari 60 huruf
    !URL_OR_EMAIL_RE.test(t) &&  // bukan tautan atau email
    !LEADING_NUMBER_RE.test(t) &&  // bukan nomor urut
    !BARE_NUMBER_LINE_RE.test(t) &&  // bukan nomor sendirian
    !KEY_VALUE_RE.test(t.replace(LEADING_MARKER_RE, ''))  // bukan baris kunci-nilai
  )
}

/**
 * Jumlah baris di awal yang berupa kepala penulis hasil salinan: "Nama tampilan", "@akun", "·", "2h" (nama dan akun bisa satu
 * baris). Hanya dibuang bila akun penulis disusul penanda "·" atau waktu, karena "Nama" lalu "@akun" lalu isi bisa saja
 * lowongan perusahaan itu sendiri.
 */
function authorHeaderLength(lines: string[]): number {
  // (Penjelasan) authorHeaderLength: ambil indeks sampai 6 baris tak kosong pertama; untuk 3 baris
  // pertama periksa baris sebelumnya mirip nama; bila baris berbentuk "Nama @akun · waktu" kembalikan
  // jumlah baris sampai situ; bila baris hanya "@akun" diikuti penanda "·" (dan waktu), kembalikan
  // jumlah baris sampai penanda/waktu. Tidak ada yang cocok -> 0 (tidak ada kepala penulis).
  const idx: number[] = []
  for (let i = 0; i < lines.length && idx.length < 6; i++) if (lines[i].trim()) idx.push(i)  // kumpulkan indeks paling banyak 6 baris tidak kosong
  // Periksa tiga baris pertama
  for (let k = 0; k < Math.min(idx.length, 3); k++) {
    if (!idx.slice(0, k).every((i) => isNameLikeLine(lines[i].trim()))) return 0  // baris sebelumnya harus mirip nama; kalau tidak, bukan header penulis
    // Baris saat ini
    const t = lines[idx[k]].trim()
    if (X_AUTHOR_INLINE_RE.test(t)) return idx[k] + 1  // baris penulis lengkap dalam satu baris: header berakhir di sini
    if (!HANDLE_ONLY_RE.test(t) || k + 1 >= idx.length) continue  // bukan akun sendirian: lanjut
    // Baris sesudahnya
    const marker = lines[idx[k + 1]].trim()
    if (!X_DOT_MARKER_RE.test(marker)) continue  // bukan penanda titik tengah: lanjut
    // Akhir header
    let end = idx[k + 1]
    if (/^[·•]$/.test(marker) && k + 2 < idx.length && X_TIME_ONLY_RE.test(lines[idx[k + 2]].trim())) end = idx[k + 2]  // titik tengah diikuti waktu di baris lain: header berakhir di baris waktu
    // Jumlah baris header
    return end + 1
  }
  // Tidak ada header penulis
  return 0
}

// Bila baris berupa kunci kosong ("apply:" tanpa nilai) kembalikan kelompoknya, selain itu null.
/** Label kunci tanpa nilai ("apply: ") disusul baris nilainya? Mengembalikan kelompok kuncinya. */
function emptyKeyLabelGroup(line: string): FieldGroup | null {
  // Cocokkan baris dengan pola kunci-nilai
  const m = KEY_VALUE_RE.exec(line.trim().replace(LEADING_NUMBER_RE, '').replace(LEADING_MARKER_RE, ''))
  // Kelompok kunci bila nilainya kosong
  return m && !m[2].trim() ? groupOfKey(m[1]) : null
}

// Apakah baris pantas disambung ke nomor butir yang terputus: akun (@akun) atau nama pendek valid.
/** Baris yang sah menjadi sambungan judul butir "N." yang terputus: akun, atau nama perusahaan pendek tanpa kunci dan tautan. */
function isHeaderContinuation(t: string): boolean {
  if (!t || BARE_NUMBER_LINE_RE.test(t)) return false  // baris kosong atau nomor sendirian: bukan lanjutan
  if (HANDLE_LINE_RE.test(t)) return true  // baris akun: lanjutan header
  if (!isNameLikeLine(t) || LEADING_MARKER_RE.test(t.charAt(0)) || wordCount(t) > 6) return false  // bukan seperti nama, atau diawali penanda, atau terlalu panjang: bukan lanjutan
  // Lanjutan bila berupa nama perusahaan yang valid
  return validCompanyName(tidy(stripParentheticals(t)))
}

// Apakah baris berbentuk "kunci: nilai" setelah nomor/penanda awal dibuang.
function isKeyValueLine(t: string): boolean {
  // Cocok bila baris berbentuk kunci-nilai
  return KEY_VALUE_RE.test(t.replace(LEADING_NUMBER_RE, '').replace(LEADING_MARKER_RE, ''))
}

/** Sambung baris yang terputus oleh elemen link: "N." + "@akun" / nama, dan "apply:" / "company:" kosong + nilainya. */
function mergeBrokenLines(lines: string[]): string[] {
  // (Penjelasan) mergeBrokenLines: dua jenis sambungan. (1) Baris yang hanya nomor ("1.") + baris
  // berikutnya berupa akun/nama -> digabung "1. @akun"; baris kosong sebelum baris kunci dibuang.
  // (2) Kunci kosong "apply:" + baris berikutnya berupa tautan, atau "company:" + akun/nama -> digabung.
  // Closure `nextFilled(from)` mencari indeks baris tak kosong berikutnya. Loop `while` dengan indeks
  // manual karena beberapa baris dilompati sekaligus.
  const out: string[] = []
  const nextFilled = (from: number): number => {  // cari indeks baris berikutnya yang terisi
    // Mulai dari indeks awal
    let j = from
    // Lewati baris kosong
    while (j < lines.length && !lines[j].trim()) j++
    // Kembalikan indeks
    return j
  }
  // Indeks baris saat ini
  let i = 0
  // Telusuri semua baris
  while (i < lines.length) {
    // Baris saat ini
    const t = lines[i].trim()
    // Indeks baris terisi berikutnya
    const j = nextFilled(i + 1)
    // Isi baris berikutnya
    const next = j < lines.length ? lines[j].trim() : ''
    if (BARE_NUMBER_LINE_RE.test(t) && isHeaderContinuation(next)) {  // nomor sendirian diikuti nama: gabungkan
      // Gabungkan nomor dan nama
      out.push(`${t} ${next}`)
      // Lompati baris yang digabung
      i = j + 1
      // Baris kosong antara judul butir dan baris kuncinya hanya sisa tata letak halaman.
      // Cari baris terisi berikutnya
      const k = nextFilled(i)
      if (k < lines.length && isKeyValueLine(lines[k].trim())) i = k  // baris itu kunci-nilai: lompati juga
      // Lanjut
      continue
    }
    // Kelompok kunci yang nilainya ada di baris berikutnya
    const group = emptyKeyLabelGroup(t)
    if ((group === 'apply' && BARE_LINK_TOKEN_RE.test(next)) || (group === 'company' && next && (HANDLE_ONLY_RE.test(next) || isHeaderContinuation(next)))) {  // kunci "apply" diikuti tautan, atau "company" diikuti akun atau nama
      // Gabungkan kunci dengan nilainya
      out.push(`${t} ${next}`)
      // Lompati baris nilai
      i = j + 1
      // Lanjut
      continue
    }
    // Baris lain dipertahankan apa adanya
    out.push(lines[i])
    // Maju satu baris
    i++
  }
  // Kembalikan baris yang sudah digabung
  return out
}

/**
 * (Langkah normalizeCopiedPostText)
 * 1. Samakan baris baru ke "\n"; buang karakter tak terlihat (spasi lebar nol U+200B, U+200C, U+2060,
 *    BOM U+FEFF) dan ubah spasi tak terputus (NBSP, U+00A0) menjadi spasi biasa.
 * 2. Buang kepala penulis di awal (authorHeaderLength).
 * 3. Buang ekor antarmuka dari bawah (baris kosong, hitungan, "Views", dst). Hitungan polos
 *    dibuang hanya bila ekor jelas dari X (ada baris antarmuka, atau minimal dua hitungan).
 * 4. Buang baris sampah antarmuka di badan, termasuk pasangan "hitungan + label".
 * 5. Sambung baris terputus (mergeBrokenLines).
 * 6. Bila tidak ada perubahan sama sekali, kembalikan teks ASLI persis; selain itu hasil di-trim.
 */
/**
 * Rapikan teks salinan halaman web sebelum dibaca parser: buang kepala penulis dan sisa antarmuka X, lalu sambung judul butir
 * dan nilai kunci yang terputus. Idempoten, dan mengembalikan `text` apa adanya bila tidak ada yang perlu dirapikan.
 */
export function normalizeCopiedPostText(text: string): string {
  if (!text) return text  // teks kosong: tidak diubah
  // Samakan akhir baris
  const unixText = text.replace(/\r\n?/g, '\n')
  // Dua regex berisi karakter tak terlihat yang tertulis langsung di sumber kode: yang pertama
  // membuang U+200B, U+200C, U+2060, U+FEFF; yang kedua mengubah NBSP (U+00A0) menjadi spasi.
  // Buang karakter tak terlihat dan spasi non-pecah
  const cleaned = unixText.replace(/[​‌⁠﻿]/g, '').replace(/ /g, ' ')
  // Pecah per baris
  let lines = cleaned.split('\n')

  // Panjang header penulis (tempelan dari X atau Twitter)
  const head = authorHeaderLength(lines)
  if (head > 0) lines = lines.slice(head)  // ada header: buang

  // (Penjelasan) `tail` menunjuk indeks setelah baris terakhir yang dipertahankan; loop mundur
  // dari bawah menggeser `tail` selama baris adalah kosong, hitungan, atau antarmuka.
  // Ekor salinan: baris kosong, hitungan interaksi, dan sisa antarmuka. Hitungan polos ("12", "1.2K") hanya dibuang bila ekornya
  // jelas milik X (ada baris antarmuka, atau dua hitungan berurutan), supaya angka di akhir caption biasa tidak ikut hilang.
  let tail = lines.length
  // Jumlah baris angka statistik di bagian bawah
  let counts = 0
  // Jumlah baris sisa antarmuka di bagian bawah
  let chrome = 0
  // Telusuri dari baris terakhir ke atas
  while (tail > 0) {
    // Baris saat ini
    const t = lines[tail - 1].trim()
    if (!t) tail--  // baris kosong: lewati
    else if (X_COUNT_RE.test(t)) {  // angka statistik
      // Hitung
      counts++
      // Mundur
      tail--
    } else if (isXNoiseLine(t)) {  // sisa antarmuka (misal "Show more")
      // Hitung
      chrome++
      // Mundur
      tail--
    } else if (X_STAT_LABEL_RE.test(t)) tail--  // label statistik
    else break  // bukan semuanya: berhenti
  }
  if (chrome > 0 || counts >= 2) lines = lines.slice(0, tail)  // ada sisa antarmuka atau paling sedikit dua angka: buang bagian bawah

  // Penyaringan baris badan. `kept.length = k` memotong array sampai indeks k (membuang hitungan
  // yang baru dimasukkan beserta sisa setelahnya) saat label statistik ditemukan.
  const kept: string[] = []
  // Telusuri semua baris
  for (const line of lines) {
    // Teks baris
    const t = line.trim()
    if (isXNoiseLine(t)) continue  // sisa antarmuka: lewati
    if (X_STAT_LABEL_RE.test(t)) {  // label statistik di tengah teks
      // "12.3K" lalu "Views" pada baris sendiri-sendiri: hitungan dan labelnya dibuang bersama.
      let k = kept.length - 1
      // Mundur ke baris terisi sebelumnya
      while (k >= 0 && !kept[k].trim()) k--
      if (k >= 0 && X_COUNT_RE.test(kept[k].trim())) {  // baris itu angka statistik
        // Buang angka statistik
        kept.length = k
        // Lanjut
        continue
      }
    }
    // Simpan baris
    kept.push(line)
  }

  // Gabungkan baris yang terputus
  const merged = mergeBrokenLines(kept)
  // Gabungkan jadi satu teks
  const result = merged.join('\n')
  if (head === 0 && cleaned === unixText && result === cleaned) return text  // tidak ada yang berubah: kembalikan teks asli
  // Kembalikan teks yang sudah dibersihkan
  return result.trim()
}

// ---------------------------------------------------------------------------------------------------------------------
// Lokasi
// ---------------------------------------------------------------------------------------------------------------------

// (Penjelasan) cleanLocationValue: buang URL, "www...", dan email; potong dari kata kerja
// lamaran ("apply", "daftar", "hubungi", ...) sampai akhir; buang tagar; buang "()" kosong dan
// "(" menggantung; buang ")" tanpa pasangan dengan penghitung `depth` (`[...s]` memecah string
// menjadi array karakter lalu `filter` menyaring); tidy; buang titik akhir; potong 120 karakter.
/** Bersihkan nilai lokasi dari tautan, email, ekor "apply: ...", dan tagar. Kosong bila tidak ada sisanya. */
export function cleanLocationValue(value: string): string {
  // Salinan nilai
  let s = value
  // Buang tautan dan email
  s = s.replace(/https?:\/\/\S*/gi, ' ').replace(/\bwww\.\S*/gi, ' ').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, ' ')
  // Buang keterangan cara melamar di akhir
  s = s.replace(
    /\s*[-–—|•·,;(]?\s*\b(?:apply|link|cara\s+melamar|how\s+to\s+apply|daftar|lamar|kirim|contact|hubungi|email)\b.*$/i,  // buang kata cara melamar dan semua teks sesudahnya
    '',  // ganti dengan teks kosong
  )
  // Buang tagar
  s = s.replace(/#\w+/g, ' ')
  // Buang kurung kosong dan kurung yang tidak tertutup
  s = s.replace(/\(\s*\)/g, ' ').replace(/\(\s*$/, ' ')
  // Kurung tutup tanpa pasangan terbawa dari kalimat sekitarnya: "(Penempatan: Sleman, Remote):" -> "Sleman, Remote".
  let depth = 0
  // Buang kurung yang tidak berpasangan
  s = [...s]
    .filter((ch) => {  // saring karakter
      if (ch === '(') depth++  // kurung buka menambah kedalaman
      else if (ch === ')') {  // kurung tutup
        if (depth === 0) return false  // tanpa pasangan: buang
        // Kurangi kedalaman
        depth--
      }
      // Pertahankan karakter
      return true
    })
    .join('')  // gabungkan kembali
  // Titik akhir kalimat bukan bagian lokasi ("Yogyakarta (Di kantor).").
  return tidy(s).replace(/\.+$/, '').trim().slice(0, 120)
}

// Daftar kota/daerah yang dikenali sebagai cadangan lokasi (hanya 24 entri), dan juga dipakai
// validCompanyName supaya nama kota tidak dianggap perusahaan.
const KNOWN_CITIES = [
  'Jakarta',  // Jakarta
  'Bandung',  // Bandung
  'Surabaya',  // Surabaya
  'Yogyakarta',  // Yogyakarta
  'Jogja',  // Jogja
  'Semarang',  // Semarang
  'Medan',  // Medan
  'Denpasar',  // Denpasar
  'Bali',  // Bali
  'Malang',  // Malang
  'Tangerang',  // Tangerang
  'Bekasi',  // Bekasi
  'Depok',  // Depok
  'Bogor',  // Bogor
  'Makassar',  // Makassar
  'Batam',  // Batam
  'Palembang',  // Palembang
  'Balikpapan',  // Balikpapan
  'Pontianak',  // Pontianak
  'Manado',  // Manado
  'Banjarmasin',  // Banjarmasin
  'Pekanbaru',  // Pekanbaru
  'Padang',  // Padang
  'Lampung',  // Lampung
]
// Regex dinamis: `\b(Jakarta|Bandung|...)\b`. Tanpa flag i, jadi hanya cocok bila ditulis
// berawalan huruf kapital persis seperti di daftar.
const CITY_RE = new RegExp(`\\b(${KNOWN_CITIES.join('|')})\\b`)

// Hasil pembacaan lokasi: nilai dan apakah benar-benar ditemukan (false = nilai bawaan).
export interface ExtractedLocation {
  value: string  // nilai lokasi
  found: boolean  // true bila lokasi ditemukan di teks
}

/**
 * Membaca lokasi kerja dari caption. Berurutan, yang pertama berhasil menang: hint dari pengguna ->
 * baris berkunci "lokasi/location/penempatan/..." -> bentuk longgar "Lokasi - X" di teks -> penanda pin
 * (emoji pin) -> kata remote/wfh/work from home ("Remote") -> nama kota dari KNOWN_CITIES ->
 * nilai bawaan 'Indonesia' dengan `found: false`.
 *
 * @param lines Baris caption.
 * @param text  Teks lengkap.
 * @param hint  Petunjuk lokasi dari pengguna (opsional).
 * Kalau diubah: `found: false` menandai bidang "belum terbaca" sehingga UI meminta pemeriksaan.
 */
export function extractLocationValue(lines: CaptionLine[], text: string, hint?: string): ExtractedLocation {
  if (hint && hint.trim()) return { value: hint.trim().slice(0, 120), found: true }  // petunjuk dari pengguna dipakai langsung

  // Cari baris berkunci lokasi
  for (const line of lines) {
    if (line.kv?.group !== 'location') continue  // bukan baris lokasi: lewati
    // Bersihkan nilai
    const cleaned = cleanLocationValue(line.kv.value)
    if (cleaned.length >= 2) return { value: cleaned, found: true }  // cukup panjang: pakai
  }
  // Bentuk lain: "Lokasi - Jakarta", "Work location: ...", atau penanda pin.
  // Regex longgar: kata kunci lokasi + ':' atau '-' + 2-80 karakter sampai akhir baris (grup 1).
  const loose = text.match(/(?:lokasi|penempatan|location)\s*[:\-]\s*([^\n]{2,80})/i)
  if (loose) {  // ada kata kunci lokasi di tengah kalimat
    // Bersihkan nilai
    const cleaned = cleanLocationValue(loose[1])
    if (cleaned.length >= 2) return { value: cleaned, found: true }  // cukup panjang: pakai
  }
  // Cari tanda lokasi (pin)
  const pin = text.match(/📍\s*([^\n]{2,80})/)
  if (pin) {  // ada
    // Bersihkan nilai
    const cleaned = cleanLocationValue(pin[1])
    if (cleaned.length >= 2) return { value: cleaned, found: true }  // cukup panjang: pakai
  }
  // Regex remote: `(?:fully\s+|100%\s+)?remote\b` (boleh didahului "fully"/"100%"), atau `wfh`,
  // atau "work from home".
  if (/\b(?:fully\s+|100%\s+)?remote\b|\bwfh\b|work\s+from\s+home/i.test(text)) return { value: 'Remote', found: true }
  // Cari nama kota yang dikenal
  const city = text.match(CITY_RE)
  if (city) return { value: city[1], found: true }  // ada: pakai
  // Tidak ditemukan: lokasi bawaan
  return { value: OFF_PORTAL_LOCATION_DEFAULT, found: false }
}
