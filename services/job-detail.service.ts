// Tipe klien Supabase (hanya tipe). Dipakai untuk membaca dan memperbarui tabel `jobs`.
/*
 * =====================================================================================================
 * services/job-detail.service.ts  |  MEMBACA HALAMAN LOWONGAN ASLI DAN MELENGKAPI BARIS `jobs`
 * =====================================================================================================
 *
 * PERAN FILE
 *   Hasil pencarian hanya menyimpan ringkasan lowongan (judul, perusahaan, kota, cuplikan deskripsi). File ini
 *   membuka halaman lowongan aslinya (khusus JobStreet dan Dealls), membaca data yang tertanam di HTML
 *   (JSON-LD, window.SEEK_REDUX_DATA, __NEXT_DATA__), lalu memasang deskripsi lengkap, daftar syarat, gaji,
 *   dan skill ke baris tabel `jobs`. enrichJob() hanya mengisi bidang yang jadi LEBIH BAIK dan tidak menimpa data bagus.
 *   Ini scraping pasif: tanpa klik, tanpa login, tanpa melewati captcha. Glints tidak didukung karena halamannya dilindungi captcha.
 *
 * POSISI DI ALUR APPLIFY
 *   (a) Pengguna membuka detail kartu di /jobs
 *         -> POST /api/jobs/:id/enrich   (api/routes/jobs.ts, dibatasi 30 permintaan per menit per pengguna)
 *         -> enrichJob()                 <== FILE INI
 *   (b) Sesudah pencarian: POST /api/automation/search -> automation.service.ts -> job-detail-ingest.service.ts
 *         (antrean latar) -> enrichJob().
 *   (c) Admin: POST /api/jobs/backfill -> job-backfill.service.ts -> enrichJob().
 *   (d) Saat hasil pencarian disimpan, job-ingest.service.ts memakai DETAIL_HOSTS dan isDetailComplete dari file ini
 *       untuk menentukan kolom detail_state awal.
 *   File ini memanggil: services/salary.ts (urai gaji), mcp/shared/utils.ts (htmlToText),
 *   services/public-url-dns.service.ts (cegah DNS rebinding), services/private-job-access.ts (kepemilikan lowongan privat).
 *
 * ANALOGI LARAVEL
 *   Seperti Service class berisi "scraper" (Http::get lalu DOMCrawler/regex) ditambah method update ke model Job
 *   yang hanya mengisi kolom kosong ( ->fill() selektif, bukan ->update() buta ). Kunci `detail_state` mirip kolom
 *   status proses (pending / complete / unavailable) pada tabel.
 *
 * DAFTAR ISI
 *   Tipe & konstanta        JobDetail, DetailResult, DETAIL_HOSTS (daftar putih host), batas ukuran/waktu
 *   Teks & syarat           descriptionToText, extractRequirements (mesin keadaan baris demi baris)
 *   Penguraian halaman      balancedJson, parseJsonLoose, parseSeekReduxData, parseJsonLdJobPosting, parseNextData,
 *                           findDeallsJob, detailFrom*, isClosedJobPage, parseJobPage
 *   Mengambil halaman       readLimited, getPage (redirect manual + cek DNS), fetchJobDetailResult, fetchJobDetail
 *   Pelengkapan baris       ENRICH_REASONS, isDetailComplete, enrichJob
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Bagaimana mencegah SSRF (server dipaksa membuka alamat internal) karena URL berasal dari data hasil scraping?
 *   J: Berlapis: host harus ada di DETAIL_HOSTS, HTTPS, tanpa port khusus dan tanpa user:password (isAllowed); redirect dilakukan
 *      manual (redirect: 'manual') dan host tujuan dicek ulang di setiap lompatan (maksimum 3); DNS host diverifikasi tidak menunjuk IP
 *      privat (verifyPublicUrlDns); waktu tunggu 15 detik; isi dibatasi 3 MB (readLimited).
 *   T: Kenapa tidak membuka halaman dengan browser otomatis?
 *   J: Data lowongan sudah ada di HTML sebagai JSON tertanam, jadi cukup satu permintaan HTTP. Lebih cepat, murah, dan tidak perlu login.
 *   T: Apa yang terjadi bila lowongan sudah ditutup di situs asal?
 *   J: Halaman menjawab 404/410 atau menandai expired/closed (isClosedJobPage). enrichJob lalu mengubah jobs.status menjadi 'closed' supaya
 *      tidak tampil lagi di daftar dan tidak dilamar.
 *   T: Apa gunanya detail_state?
 *   J: Penanda kemajuan pelengkapan: 'pending' (belum dibaca), 'complete' (sudah dibaca), 'unavailable' (tidak bisa dibaca). Dipakai agar
 *      antrean latar tidak mengulang lowongan yang sudah selesai atau memang mustahil dibaca.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
// Teks User-Agent yang meniru browser, dikirim di header permintaan agar situs tidak langsung menolak klien otomatis.
import { BROWSER_LIKE_USER_AGENT } from '../mcp/shared/types.js'
// htmlToText = pengubah HTML menjadi teks biasa (membuang tag, merapikan spasi) dari mcp/shared/utils.ts.
import { htmlToText } from '../mcp/shared/utils.js'
// Pembantu gaji dari services/salary.ts: parseSalaryLabel (teks gaji -> angka), periodFromMode (unit "MONTH"/"YEAR" -> period),
// sanitizeSalary (rapikan dan validasi), toDbSalary (ubah ke kolom salary_* di tabel jobs), ParsedSalary (tipe hasil).
import { parseSalaryLabel, periodFromMode, sanitizeSalary, toDbSalary, type ParsedSalary } from './salary.js'

/**
 * Job Detail Service — melengkapi lowongan yang tersimpan dari hasil pencarian (hanya judul, perusahaan, lokasi,
 * dan cuplikan deskripsi) dengan isi halaman lowongannya: deskripsi lengkap, syarat, gaji, dan skill.
 *
 *  - fetchJobDetail   : ambil dan urai SATU halaman lowongan (JobStreet, Dealls). Tanpa klik, tanpa login, tanpa
 *                       melewati captcha. Glints tidak didukung: halamannya dilindungi captcha.
 *  - extractRequirements : ambil butir syarat dari teks deskripsi (bagian "Kualifikasi", "Requirements", ...).
 *  - enrichJob        : pasang hasilnya ke baris `jobs`, hanya bidang yang jadi lebih baik, tanpa menimpa data bagus.
 *
 * Keamanan: URL berasal dari kolom `jobs.external_url` yang diisi hasil scraping, jadi host dibatasi ke daftar
 * putih per platform (HTTPS, tanpa port khusus), setiap lompatan redirect dicek ulang sebelum diikuti,
 * waktu tunggu 15 detik, dan isi dibatasi 3 MB.
 */

/**
 * Hasil penguraian satu halaman lowongan: descriptionText (teks bersih), descriptionHtml (HTML asli, opsional),
 * requirements (butir syarat), salary (gaji terurai atau null), skills (daftar skill).
 */
export interface JobDetail {
  descriptionHtml?: string  // HTML mentah deskripsi dari situs, bila ada
  descriptionText: string  // deskripsi dalam teks polos
  requirements: string[]  // daftar butir persyaratan hasil ekstraksi
  salary: ParsedSalary | null  // gaji hasil baca, null bila tidak ada
  skills: string[]  // daftar skill
}

// Alasan kegagalan: 'unsupported' (platform/host tidak didukung), 'not_found' (halaman ada tapi isinya tidak dikenali),
// 'gone' (lowongan sudah ditutup), 'failed' (gagal sementara: jaringan, HTTP 5xx, ukuran terlalu besar). Union type = salah satu string itu.
/** gone = lowongan sudah ditutup di situs asal (HTTP 404/410, atau halaman yang ditandai kedaluwarsa/ditutup). */
export type DetailFailure = 'unsupported' | 'not_found' | 'gone' | 'failed'
/** ok=true -> `detail` terisi; ok=false -> `reason` terisi. (Bukan union: tsconfig tidak strict, union boolean tidak menyempit.) */
export interface DetailResult {
  ok: boolean  // true bila halaman berhasil diambil dan dibaca
  detail?: JobDetail  // detail lowongan, ada bila ok bernilai true
  reason?: DetailFailure  // alasan gagal bila ok bernilai false
}

// verifyPublicUrlDns = pemeriksaan DNS anti-rebinding (public-url-dns.service.ts); DnsLookupFn = tipe fungsi resolver DNS (bisa diganti di tes).
// Catatan: impor ini sengaja berada di tengah file (setelah beberapa deklarasi); secara fungsi tidak ada bedanya karena impor selalu diangkat (hoisted) ke atas.
import { verifyPublicUrlDns, type DnsLookupFn } from './public-url-dns.service.js'
// isJobAccessibleToUser = true bila baris lowongan boleh diakses pengguna (lowongan privat hanya untuk pemiliknya).
import { isJobAccessibleToUser } from './private-job-access.js'

// Opsi pengambilan halaman: timeoutMs (batas waktu), maxBytes (batas ukuran), dnsLookup (resolver DNS pengganti untuk tes).
export interface FetchDetailOptions {
  timeoutMs?: number  // batas waktu satu permintaan HTTP, milidetik
  maxBytes?: number  // batas ukuran halaman yang dibaca, byte
  /** Opsional: resolver DNS untuk uji anti-rebinding. Pada fetch produksi bawaan dicek otomatis. */
  dnsLookup?: DnsLookupFn
}

// DAFTAR PUTIH (whitelist) host per platform. Ini pagar keamanan utama: hanya host di sini yang pernah diminta.
// `Record<string, readonly string[]>` = objek berkunci string dengan nilai array read-only. Menambah platform baru
// berarti menambah baris di sini DAN menulis pengurai halamannya di parseJobPage.
/** Host yang boleh diambil, per platform. Platform di luar daftar ini tidak didukung. */
export const DETAIL_HOSTS: Record<string, readonly string[]> = {
  jobstreet: ['id.jobstreet.com', 'www.jobstreet.co.id', 'jobstreet.co.id'],  // host Jobstreet yang diizinkan
  dealls: ['dealls.com', 'www.dealls.com'],  // host Dealls yang diizinkan
}

// 15.000 ms = 15 detik batas waktu satu permintaan halaman.
export const DETAIL_TIMEOUT_MS = 15_000
// 3 MB (3 x 1024 x 1024 byte). Respons yang lebih besar ditolak oleh readLimited.
export const DETAIL_MAX_BYTES = 3 * 1024 * 1024
// Maksimum 3 kali mengikuti redirect (lihat getPage).
const MAX_REDIRECTS = 3
// Deskripsi dipotong di 20.000 karakter agar baris tabel tidak membengkak.
const MAX_DESCRIPTION_CHARS = 20_000
// Maksimum 15 butir syarat; tiap butir maksimum 200 karakter (MAX_REQUIREMENT_CHARS); skill maksimum 20 (MAX_SKILLS).
const MAX_REQUIREMENTS = 15
const MAX_REQUIREMENT_CHARS = 200  // batas panjang satu butir persyaratan
const MAX_SKILLS = 20  // batas jumlah skill yang disimpan

// Menentukan platform dari host URL. Langkah: parse URL (try/catch: URL rusak -> null), ambil hostname huruf kecil, cari di DETAIL_HOSTS
// platform mana yang memuat host itu. Contoh: https://dealls.com/loker/x -> 'dealls'. Host tak dikenal -> null.
/** Platform yang cocok untuk sebuah URL (dari host), atau null. */
export function platformForUrl(url: string | null | undefined): string | null {
  if (!url) return null  // tanpa URL tidak ada platform
  // Nama host dari URL
  let host: string
  try {  // URL yang rusak membuat new URL melempar galat
    host = new URL(url).hostname.toLowerCase()  // ambil hostname dengan huruf kecil
  } catch {  // URL tidak valid
    return null  // bukan platform yang dikenal
  }
  // Cocokkan host dengan daftar host setiap platform
  for (const [platform, hosts] of Object.entries(DETAIL_HOSTS)) if (hosts.includes(host)) return platform
  return null  // tidak cocok dengan platform mana pun
}

// Pagar host: true hanya bila platform dikenal, protokol https, TIDAK ada port eksplisit (`!u.port`), TIDAK ada user/password di URL, dan
// hostname ada di daftar putih platform. Dipanggil sebelum permintaan pertama dan untuk setiap host tujuan redirect.
// Kalau diubah: melonggarkan cek (mis. membolehkan http) membuka celah SSRF/penyadapan.
function isAllowed(platform: string, u: URL): boolean {
  // Daftar host yang diizinkan untuk platform ini
  const hosts = DETAIL_HOSTS[platform]
  // Aman bila platform dikenal, protokol https, tanpa port, tanpa nama pengguna atau kata sandi, dan host ada di daftar (mencegah permintaan ke server lain)
  return Boolean(hosts) && u.protocol === 'https:' && !u.port && !u.username && !u.password && hosts.includes(u.hostname.toLowerCase())
}

// ---------------------------------------------------------------------------------------------------------
// HTML -> teks
// ---------------------------------------------------------------------------------------------------------

// Mengembalikan entitas HTML dasar menjadi karakter asli. Flag `g` = semua kemunculan, `i` = abaikan huruf besar/kecil.
// `&amp;` SENGAJA terakhir supaya teks seperti "&amp;lt;" tidak diterjemahkan dua kali menjadi "<".
function unescapeMarkup(s: string): string {
  // Kembalikan entitas &lt; &gt; &quot; dan sejenisnya ke karakter asli; &amp; terakhir agar tidak diproses dua kali
  return s.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, '&')
}

/**
 * Mengubah HTML deskripsi menjadi teks per baris (bagian dari JobDetail.descriptionText).
 * Parameter: html bertipe unknown (apa saja); hanya string tak kosong yang diproses. Nilai kembali: string (kosong bila tidak ada isi).
 * Langkah: (1) bila HTML ter-escape, unescape; (2) ubah tiap `<li>` menjadi baris baru berawalan "• "; (3) htmlToText; (4) pecah per baris,
 * trim, buang baris kosong; (5) bila lebih dari 20.000 karakter, potong, dan bila ada baris baru setelah 80% batas, potong di baris itu.
 * Kalau diubah: tanpa langkah (2) butir daftar tidak bisa dikenali lagi oleh extractRequirements (awalan bullet hilang).
 */
/**
 * HTML deskripsi -> teks per baris. Item daftar (`<li>`) diberi awalan "• " supaya masih bisa dikenali sebagai butir,
 * karena htmlToText biasa membuang penanda daftar. Deskripsi yang HTML-nya ter-escape (&lt;p&gt;) di-unescape dulu.
 */
export function descriptionToText(html: unknown): string {
  if (typeof html !== 'string' || !html.trim()) return ''  // bukan teks atau hanya spasi: deskripsi kosong
  // Salinan kerja HTML yang akan diubah
  let src = html
  // Deteksi HTML yang ter-escape: regex pertama mencari `&lt;` diikuti `/` opsional lalu huruf (mis. "&lt;p" atau "&lt;/p"); regex kedua mencari tag
  // asli (`<` + `/` opsional + huruf). Bila ada yang ter-escape TETAPI tidak ada tag asli, berarti seluruh HTML ter-escape, maka di-unescape dulu.
  if (/&lt;\/?[a-z]/i.test(src) && !/<\/?[a-z]/i.test(src)) src = unescapeMarkup(src)
  // Regex: `<` + spasi opsional (\s*) + `li` + batas kata (\b, supaya <link> tidak ikut) + atribut apa pun ([^>]*) + `>`. Flag gi. Diganti baris baru + "• ".
  src = src.replace(/<\s*li\b[^>]*>/gi, '\n• ')
  // Rantai: htmlToText -> split('\n') jadi array baris -> map trim -> filter(Boolean) buang string kosong -> join('\n') gabung lagi.
  const text = htmlToText(src)
    .split('\n')  // pecah per baris
    .map((l) => l.trim())  // buang spasi di ujung tiap baris
    .filter(Boolean)  // buang baris kosong
    .join('\n')  // satukan kembali dengan baris baru
  // Bila terlalu panjang: cut = 20.000 karakter pertama; nl = posisi baris baru terakhir di cut. Bila posisi itu > 80% (16.000), potong
  // bersih di baris itu supaya tidak memotong kalimat di tengah; kalau tidak, pakai cut apa adanya. trimEnd membuang spasi di ujung.
  if (text.length <= MAX_DESCRIPTION_CHARS) return text
  // Potong sampai batas karakter maksimum
  const cut = text.slice(0, MAX_DESCRIPTION_CHARS)
  // Cari baris baru terakhir di potongan
  const nl = cut.lastIndexOf('\n')
  // Potong di baris baru terakhir bila letaknya di atas 80 persen panjang, agar tidak berhenti di tengah kalimat
  return (nl > MAX_DESCRIPTION_CHARS * 0.8 ? cut.slice(0, nl) : cut).trimEnd()
}

// ---------------------------------------------------------------------------------------------------------
// Syarat dari teks
// ---------------------------------------------------------------------------------------------------------

// ===== Bahan regex pencari judul bagian syarat =====
// MODIFIER: kata pendahulu opsional pada judul ("Job Requirements", "Minimum Qualifications"). `(?:...)` = grup tanpa menangkap, `|` = atau.
const MODIFIER = "(?:job|minimum|basic|key|preferred|required|general|technical|essential|additional|umum)"
// REQ_KEYWORD: kata kunci judul bagian syarat (Indonesia dan Inggris). `requirements?` = "requirement" atau "requirements";
// `what you(?:'ll)? need` = "what you need" atau "what you'll need"; `what we(?:'re| are) looking for` = "what we're/are looking for".
const REQ_KEYWORD =
  "(?:kualifikasi|persyaratan|syarat|requirements?|qualifications?|skills?|kriteria|kemampuan|what you(?:'ll)? need|what we(?:'re| are) looking for|who you are|your profile|about you|yang kami cari|yang dibutuhkan)"  // kata kunci judul bagian persyaratan (Indonesia dan Inggris)
// REQ_HEADING: pola satu baris judul syarat. Dirakit dari MODIFIER dan REQ_KEYWORD dengan template string (tanda `\\s` di dalam string
// menjadi `\s` di regex). Arti pola: awal baris (^) -> 0 sampai 2 kata modifier ((?:MODIFIER\s+){0,2}) -> satu kata kunci syarat -> 0 sampai 3
// kata tambahan ((?:\s+\S+){0,3}, mis. "Kualifikasi Pelamar") -> spasi opsional -> tanda titik dua opsional (:?) -> akhir baris ($). Flag i.
const REQ_HEADING = new RegExp(`^(?:${MODIFIER}\\s+){0,2}${REQ_KEYWORD}(?:\\s+\\S+){0,3}\\s*:?$`, 'i')
// OTHER_HEADING: judul bagian LAIN yang menandai bagian syarat sudah selesai (Responsibilities, Benefits, Tentang, Gaji, Lokasi, dst.).
// Pola dirakit dari beberapa string yang disambung `+`; strukturnya sama seperti REQ_HEADING: kata kunci, lalu sampai 3 kata tambahan, titik dua opsional.
const OTHER_HEADING = new RegExp(
  '^(?:job\\s+)?(?:responsibilit(?:y|ies)|tanggung\\s+jawab|deskripsi|description|about(?:\\s+(?:the|us|company|this))?|tentang|' +  // judul bagian lain: tanggung jawab, deskripsi, tentang perusahaan
    "benefits?|tunjangan|fasilitas|kompensasi|compensation|we\\s+offer|what\\s+we\\s+offer|what\\s+you(?:'ll)?\\s+(?:do|get)|" +  // manfaat, tunjangan, fasilitas, kompensasi, apa yang ditawarkan
    'your\\s+role|the\\s+role|perks|gaji|salary|lokasi|location|jam\\s+kerja|working\\s+hours|cara\\s+melamar|how\\s+to\\s+apply|' +  // peran, gaji, lokasi, jam kerja, cara melamar
    'catatan|notes?|company|perusahaan|overview|ringkasan|keuntungan|tugas|job\\s+scope|scope)(?:\\s+\\S+){0,3}\\s*:?$',  // catatan, perusahaan, ringkasan, cakupan tugas; boleh diikuti paling banyak 3 kata dan titik dua
  'i',  // tidak membedakan huruf besar dan kecil
)
// BULLET: awalan butir daftar. Awal baris lalu salah satu dari: (1) satu simbol bullet atau tanda strip/bintang/panah (•, ·, ▪, ●, ◦, ■, □, ✓, ✔, ►, ▶, *, –, —, -);
// (2) satu atau dua angka diikuti titik atau kurung tutup, mis. "1." atau "12)"; (3) satu huruf diikuti titik atau kurung tutup, mis. "a.".
// Setelah itu wajib minimal satu spasi (\s+). Flag i = huruf besar/kecil sama.
const BULLET = /^(?:[•·▪●◦■□✓✔►▶*–—-]|\d{1,2}[.)]|[a-z][.)])\s+/i

// Menghitung kata: pecah dengan spasi (\s+), buang string kosong, hitung panjang.
const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length
// Memotong teks ke n karakter; bila dipotong, tambahkan "…" dan buang spasi sebelum "…" (trimEnd).
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

/**
 * Mengambil butir syarat dari teks deskripsi memakai MESIN KEADAAN (state machine) baris demi baris.
 * Parameter: text (apa saja, diubah ke string). Nilai kembali: array butir syarat (maks 15, tiap butir maks 200 karakter); kosong bila tidak ada judul syarat.
 * Keadaan: inSection (sedang di dalam bagian syarat?), sawBullet (sudah ada butir berawalan simbol di bagian ini?).
 * Langkah per baris:
 *   1. Lewati baris kosong. Pisahkan awalan bullet; `body` = isi tanpa awalan.
 *   2. Bila bukan butir berawalan: bersihkan hiasan markdown di ujung (`bare`). Bila pendek (<= 70) dan tidak berakhiran titik atau titik koma
 *      dan cocok REQ_HEADING -> masuk bagian syarat (inSection = true), lanjut.
 *   3. Bila sedang di bagian syarat: judul bagian lain (OTHER_HEADING) mengakhiri bagian; sub-judul berakhiran titik dua dilewati;
 *      setelah ada butir berawalan, baris pendek tanpa tanda baca akhir dianggap judul baru dan mengakhiri bagian.
 *   4. Bila tidak sedang di bagian syarat, baris diabaikan; kalau ya, baris dimasukkan sebagai butir (dipotong clip) sampai penuh 15.
 * Kalau diubah: menurunkan batas 70 karakter membuat judul panjang tidak dikenali dan syarat tidak terambil.
 */
/**
 * Butir syarat dari teks deskripsi: baris di bawah judul yang cocok dengan kualifikasi|persyaratan|syarat|
 * requirements|qualifications|what you need|skills (dan padanannya) sampai judul bagian berikutnya.
 * Awalan butir (•, -, 1., a.) dibuang; maksimum 15 butir, tiap butir paling banyak 200 karakter. Tanpa judul
 * seperti itu hasilnya kosong (tidak menebak dari isi paragraf).
 *
 * Judul bagian berikutnya = judul yang dikenal (Responsibilities, Benefits, Tentang ...), atau, setelah ada
 * butir berawalan, baris pendek tanpa tanda baca akhir dan tanpa awalan butir.
 */
export function extractRequirements(text: unknown): string[] {
  // Daftar butir persyaratan yang terkumpul
  const items: string[] = []
  // Sedang di dalam bagian persyaratan atau tidak
  let inSection = false
  // Sudah menemukan butir berpoin di bagian ini atau belum
  let sawBullet = false
  // Telusuri teks baris demi baris
  for (const raw of String(text ?? '').split('\n')) {
    // Buang spasi di ujung baris
    const line = raw.trim()
    if (!line) continue  // baris kosong dilewati
    // BULLET.exec(line) mengembalikan hasil cocok (array, elemen [0] = awalan yang cocok) atau null. Bila ada, isi butir = baris setelah awalan.
    const bullet = BULLET.exec(line)
    // Isi baris tanpa penanda poin
    const body = (bullet ? line.slice(bullet[0].length) : line).trim()
    if (!body) continue  // baris tanpa isi dilewati
    if (!bullet) {  // baris tanpa poin: mungkin judul bagian
      // Regex /^[#*_\s]+|[*_\s]+$/g: dua alternatif yang dihubungkan `|`. (1) di awal teks: satu atau lebih karakter #, *, _, atau spasi;
      // (2) di akhir teks: satu atau lebih karakter *, _, atau spasi. Flag g agar keduanya diganti. Jadi membuang hiasan markdown seperti "## **Kualifikasi**".
      const bare = body.replace(/^[#*_\s]+|[*_\s]+$/g, '')
      // Tiga syarat judul syarat: pendek (<= 70 karakter), TIDAK berakhir titik atau titik koma (itu ciri kalimat, bukan judul), dan cocok pola REQ_HEADING.
      if (bare.length <= 70 && !/[.;]$/.test(bare) && REQ_HEADING.test(bare)) {
        inSection = true  // judul persyaratan ditemukan: mulai bagian persyaratan
        sawBullet = false  // belum ada butir berpoin di bagian ini
        continue  // lanjut ke baris berikutnya
      }
      // Sedang berada di bagian syarat: periksa apakah baris ini sebenarnya judul bagian lain/sub-judul sebelum dianggap butir.
      if (inSection) {
        // Judul bagian lain yang dikenal -> bagian syarat selesai.
        if (bare.length <= 70 && OTHER_HEADING.test(bare)) {
          inSection = false  // judul bagian lain: keluar dari bagian persyaratan
          continue  // lanjut ke baris berikutnya
        }
        // /:$/ = berakhir titik dua. Dianggap sub-judul dan dilewati (tidak jadi butir).
        // Sub-judul di dalam bagian syarat ("Pengalaman:") dilewati, bukan dimasukkan sebagai butir.
        if (/:$/.test(bare) && bare.length <= 60) continue
        // Heuristik akhir bagian: sesudah ada butir berawalan, baris pendek (<= 60 karakter, <= 6 kata) tanpa tanda baca akhir (.;,) dianggap judul bagian baru,
        // jadi bagian syarat dihentikan.
        if (sawBullet && bare.length <= 60 && wordCount(bare) <= 6 && !/[.;,]$/.test(bare)) {
          inSection = false  // baris pendek tanpa tanda baca setelah butir berpoin dianggap judul baru: bagian selesai
          continue  // lanjut ke baris berikutnya
        }
      }
    }
    // Di luar bagian syarat: abaikan baris. Hanya baris di dalam bagian syarat yang diteruskan ke bawah dan dijadikan butir.
    if (!inSection) continue
    // Simpan butir (maks 200 karakter). Setelah itu catat apakah ini butir berawalan simbol, dan berhenti bila sudah 15.
    items.push(clip(body, MAX_REQUIREMENT_CHARS))
    // Catat bahwa bagian ini memakai poin
    if (bullet) sawBullet = true
    // Berhenti bila sudah 15 butir
    if (items.length >= MAX_REQUIREMENTS) break
  }
  // Kembalikan butir persyaratan
  return items
}

// ---------------------------------------------------------------------------------------------------------
// Penguraian halaman
// ---------------------------------------------------------------------------------------------------------

/**
 * Memotong satu objek JSON yang kurung kurawalnya seimbang, dimulai di indeks `start` (harus karakter '{').
 * Alasan: JSON tertanam di tengah skrip HTML sehingga tidak tahu di mana berakhirnya; kita hitung kedalaman kurung.
 * Langkah: telusuri karakter; di dalam string (diapit tanda kutip ganda) abaikan kurung dan lompati karakter setelah backslash; di luar
 * string, '{' menambah depth dan '}' menguranginya; saat depth kembali 0, potong dari start sampai posisi itu.
 * Nilai kembali: teks JSON, atau null bila tidak pernah seimbang.
 */
/** Potong objek JSON seimbang yang dimulai di `start` (src[start] === '{'), sadar string dan escape. */
function balancedJson(src: string, start: number): string | null {
  // Kedalaman kurung kurawal saat ini
  let depth = 0
  // Sedang di dalam string JSON atau tidak
  let inStr = false
  // Telusuri karakter satu per satu mulai dari kurung buka
  for (let i = start; i < src.length; i++) {
    // Karakter saat ini
    const c = src[i]
    if (inStr) {  // sedang di dalam string
      // Karakter backslash di dalam string = escape; lompati karakter berikutnya (mis. \" bukan akhir string). Satu `\\` di kode = satu karakter backslash.
      if (c === '\\') i++
      else if (c === '"') inStr = false  // tanda kutip penutup mengakhiri string
      continue  // lanjut ke karakter berikutnya
    }
    // Tanda kutip pembuka mulai string
    if (c === '"') inStr = true
    else if (c === '{') depth++  // kurung buka menambah kedalaman
    // `--depth` mengurangi dulu baru membandingkan dengan 0 (pre-decrement). Saat 0, objek terluar tertutup: kembalikan potongan teksnya.
    else if (c === '}' && --depth === 0) return src.slice(start, i + 1)
  }
  // Kurung tidak pernah seimbang: tidak ada hasil
  return null
}

// JSON.parse yang toleran. Percobaan 1: parse apa adanya. Percobaan 2: perbaiki dua kerusakan umum pada JSON yang diserialisasi JavaScript:
// nilai `undefined` diganti `null` (regex :\s*undefined\b) dan karakter kontrol mentah (kode 0 sampai 31) diganti spasi. Gagal juga -> null.
function parseJsonLoose(raw: string): any | null {
  try {  // coba urai langsung
    // Urai teks sebagai JSON
    return JSON.parse(raw)
  } catch {  // gagal: coba lagi setelah dibersihkan
    /* coba perbaikan ringan di bawah */
  }
  try {  // coba versi yang sudah dibersihkan
    // `undefined` dari serializer JS dan karakter kontrol mentah di dalam string.
    return JSON.parse(raw.replace(/:\s*undefined\b/g, ':null').replace(/[\u0000-\u001f]+/g, ' '))
  } catch {  // tetap gagal
    // Tidak bisa dibaca sebagai JSON
    return null
  }
}

/**
 * Mengambil objek `window.SEEK_REDUX_DATA = {...}` dari halaman JobStreet (JobStreet memakai platform SEEK).
 * Langkah: cari penanda, cari '=' sesudahnya, cari '{' pertama sesudah '=', pastikan di antara '=' dan '{' hanya spasi,
 * potong JSON seimbang (balancedJson), parse (parseJsonLoose). Nilai kembali: objek atau null bila salah satu langkah gagal.
 */
/** Objek `window.SEEK_REDUX_DATA = {...}` dari halaman JobStreet, atau null. */
export function parseSeekReduxData(html: string): any | null {
  // Cari penanda data Seek (platform Jobstreet) di HTML
  const marker = html.indexOf('window.SEEK_REDUX_DATA')
  if (marker < 0) return null  // penanda tidak ada: tidak ada data
  // Cari tanda sama dengan setelah penanda
  const eq = html.indexOf('=', marker)
  if (eq < 0) return null  // tidak ada tanda sama dengan
  // Cari kurung buka objek
  const brace = html.indexOf('{', eq)
  if (brace < 0 || html.slice(eq + 1, brace).trim() !== '') return null  // antara tanda sama dengan dan kurung buka harus kosong, agar tidak salah ambil
  // Ambil teks objek JSON yang kurungnya seimbang
  const raw = balancedJson(html, brace)
  // Urai menjadi objek, atau null bila gagal
  return raw ? parseJsonLoose(raw) : null
}

// Memeriksa apakah simpul JSON-LD bertipe JobPosting. Properti @type boleh string atau array string, jadi dua kasus ditangani.
// `n?.['@type']` = akses aman dengan kurung siku karena nama properti mengandung '@'.
function isJobPostingNode(n: any): boolean {
  // Ambil tipe skema simpul
  const t = n?.['@type']
  // Tipe bisa berupa array atau teks tunggal
  return Array.isArray(t) ? t.includes('JobPosting') : t === 'JobPosting'
}

/**
 * Mencari simpul JobPosting pertama di semua blok `<script type="application/ld+json">` pada HTML.
 * JSON-LD = data terstruktur (schema.org) yang ditanam situs untuk mesin pencari. Nilai kembali: simpul atau null.
 */
/** Simpul JobPosting pertama dari semua blok `application/ld+json` (termasuk @graph dan larik). */
export function parseJsonLdJobPosting(html: string): any | null {
  // Regex pencari blok JSON-LD: `<script` + batas kata, atribut apa pun sebelum type ([^>]*), atribut `type`, tanda sama dengan, kutip (ganda atau tunggal), teks application/ld+json (garis miring dan plus di-escape
  // dengan backslash), kutip penutup, atribut sisa dan `>`, lalu GRUP TANGKAP ([\s\S]*?) = isi skrip (apa saja termasuk baris baru, selunak mungkin / lazy),
  // sampai tag penutup </script>. Flag g (cari semua, dipakai dengan exec berulang) dan i.
  const re = /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  // Hasil pencarian regex saat ini
  let m: RegExpExecArray | null
  // Pola umum membaca semua kecocokan regex global: exec dipanggil berulang (indeks pencarian maju sendiri) sampai mengembalikan null. m[1] = isi grup tangkap.
  while ((m = re.exec(html)) !== null) {
    // Urai isi tag skrip sebagai JSON
    const data = parseJsonLoose(m[1].trim())
    if (!data) continue  // gagal diurai: lewati
    // Penelusuran melebar (BFS): `stack` sebenarnya bekerja sebagai antrean karena memakai shift() (ambil dari depan). Array dan properti @graph diratakan
    // ke dalam antrean; kembali begitu ditemukan simpul bertipe JobPosting.
    const stack: any[] = [data]
    while (stack.length) {  // telusuri antrean simpul
      // Ambil simpul berikutnya
      const node = stack.shift()
      if (Array.isArray(node)) stack.push(...node)  // array: masukkan semua anggotanya ke antrean
      else if (node && typeof node === 'object') {  // objek biasa
        // Ketemu lowongan (JobPosting): kembalikan
        if (isJobPostingNode(node)) return node
        // Telusuri juga @graph, struktur JSON-LD yang membungkus beberapa entitas
        if (Array.isArray(node['@graph'])) stack.push(...node['@graph'])
      }
    }
  }
  // Tidak ada JobPosting di halaman
  return null
}

// Merapikan skill: terima array, atau string dipecah pada koma, titik koma, atau baris baru; elemen objek diambil properti name; buang yang bukan string,
// rapikan spasi ganda, dan hanya simpan yang panjangnya 1..60. `(x): x is string` = type guard (memberi tahu TypeScript hasil filter pasti string).
// `[...new Set(out)]` membuang duplikat, lalu dipotong 20 (MAX_SKILLS).
function cleanSkills(v: unknown): string[] {
  // Skill bisa berupa array, teks yang dipisah koma, titik koma, atau baris baru, atau kosong
  const list: unknown[] = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;\n]/) : []
  // Rapikan daftar skill
  const out = list
    .map((x) => (typeof x === 'string' ? x : (x as any)?.name))  // ambil nama bila elemen berupa objek
    .filter((x): x is string => typeof x === 'string')  // hanya teks yang dipakai
    .map((x) => x.replace(/\s+/g, ' ').trim())  // rapatkan spasi ganda
    .filter((x) => x.length > 0 && x.length <= 60)  // buang yang kosong atau lebih dari 60 karakter
  // Hapus duplikat dan batasi jumlahnya
  return [...new Set(out)].slice(0, MAX_SKILLS)
}

// Mengubah properti `baseSalary` JSON-LD (schema.org MonetaryAmount) menjadi ParsedSalary. Bentuk yang ditangani: value berupa objek (minValue, maxValue,
// unitText), angka tunggal, atau string (angka murni atau teks gaji lewat parseSalaryLabel). `??` memilih nilai pertama yang bukan null/undefined.
// sanitizeSalary membuang nilai tak masuk akal. Tak ada data -> null.
function salaryFromBaseSalary(base: any): ParsedSalary | null {
  // baseSalary bisa berupa array: ambil elemen pertama
  const b = Array.isArray(base) ? base[0] : base
  if (!b || typeof b !== 'object') return null  // bukan objek: tidak ada gaji
  // Nilai gaji
  const v = b.value
  // Mata uang dari baseSalary atau dari value
  const currency = b.currency ?? (v && typeof v === 'object' ? v.currency : undefined)
  if (v && typeof v === 'object') {  // value berupa objek: rentang minimum dan maksimum
    // Bersihkan dan validasi rentang gaji
    return sanitizeSalary({ min: v.minValue ?? v.value, max: v.maxValue ?? v.value, currency, period: periodFromMode(v.unitText) })
  }
  // value berupa angka: gaji tunggal, minimum sama dengan maksimum
  if (typeof v === 'number') return sanitizeSalary({ min: v, max: v, currency, period: periodFromMode(b.unitText) })
  if (typeof v === 'string') {  // value berupa teks
    // Coba ubah ke angka
    const n = Number(v)
    // Angka valid: gaji tunggal; bila bukan angka (misal "Rp 5 jt"), baca sebagai label gaji
    return Number.isFinite(n) ? sanitizeSalary({ min: n, max: n, currency, period: periodFromMode(b.unitText) }) : parseSalaryLabel(v)
  }
  // Tidak ada informasi gaji
  return null
}

// Membuat JobDetail dari simpul JobPosting JSON-LD (deskripsi HTML, syarat diurai dari teks, gaji dari baseSalary, skill dari properti skills). Tanpa teks -> null.
function detailFromJsonLd(node: any): JobDetail | null {
  // Deskripsi HTML dari JSON-LD
  const html = typeof node?.description === 'string' ? node.description : ''
  // Ubah ke teks polos
  const text = descriptionToText(html)
  if (!text) return null  // tanpa deskripsi: lowongan tidak dipakai
  return {  // susun detail lowongan
    descriptionHtml: html,  // HTML asli
    descriptionText: text,  // teks polos
    requirements: extractRequirements(text),  // persyaratan hasil ekstraksi
    salary: salaryFromBaseSalary(node.baseSalary),  // gaji dari baseSalary
    skills: cleanSkills(node.skills),  // skill dari data skema
  }
}

// Membuat JobDetail dari SEEK_REDUX_DATA JobStreet. Jalur data: data.jobdetails.result.job; deskripsi dari job.content (HTML), cadangan job.abstract;
// gaji dari teks label (job.salary atau job.salary.label) lewat parseSalaryLabel. `?.` memotong rantai bila ada bagian yang hilang.
function detailFromSeek(data: any): JobDetail | null {
  // Telusuri ke data lowongan di struktur Seek
  const job = data?.jobdetails?.result?.job
  if (!job || typeof job !== 'object') return null  // data tidak ada atau bukan objek
  // Isi lowongan dalam HTML
  const html = typeof job.content === 'string' ? job.content : ''
  // Teks polos dari isi lowongan; cadangan dari abstrak
  const text = descriptionToText(html) || descriptionToText(typeof job.abstract === 'string' ? job.abstract : '')
  if (!text) return null  // tanpa teks: lowongan tidak dipakai
  // Label gaji: teks atau objek yang punya label
  const label = typeof job.salary === 'string' ? job.salary : typeof job.salary?.label === 'string' ? job.salary.label : null
  return {  // susun detail lowongan
    descriptionHtml: html || undefined,  // HTML asli, undefined bila kosong
    descriptionText: text,  // teks polos
    requirements: extractRequirements(text),  // persyaratan hasil ekstraksi
    salary: parseSalaryLabel(label),  // gaji dari label
    skills: [],  // Seek tidak menyediakan skill terpisah
  }
}

// Mengambil JSON dari `<script id="__NEXT_DATA__">` (data halaman situs Next.js seperti Dealls). Regex mirip parseJsonLdJobPosting tetapi
// mencari atribut id bernilai __NEXT_DATA__, tanpa flag g karena hanya satu blok yang dibutuhkan.
/** Isi `<script id="__NEXT_DATA__">` halaman Next.js (Dealls), atau null. */
export function parseNextData(html: string): any | null {
  // Ambil JSON dari tag __NEXT_DATA__ milik Next.js (dipakai Dealls)
  const m = /<script\b[^>]*\bid\s*=\s*["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)
  // Urai bila ada
  return m ? parseJsonLoose(m[1].trim()) : null
}

// Mencari objek lowongan di dalam pohon __NEXT_DATA__ Dealls. Penelusuran melebar dengan antrean, dibatasi memeriksa maksimum 5000 simpul
// (`seen++ < 5000`) agar tidak berputar lama pada data besar. Simpul dianggap lowongan bila bukan array, `role` berupa string, dan
// salah satu dari description, responsibilities, requirements berupa string. Mengembalikan simpul pertama yang cocok atau null.
/**
 * Objek lowongan di __NEXT_DATA__ Dealls (props.pageProps.dehydratedState.queries[0].state.data): ciri-cirinya
 * `role` berupa string dan salah satu dari description/responsibilities/requirements berupa string HTML.
 * Objek terjemahan i18n yang juga punya kunci `requirements` (isinya "Kualifikasi") tidak punya `role`.
 */
export function findDeallsJob(data: any): any | null {
  // Antrean penelusuran melebar
  const queue: any[] = [data]
  // Jumlah simpul yang sudah dilihat
  let seen = 0
  // Batasi 5000 simpul agar tidak berputar terlalu lama
  while (queue.length && seen++ < 5000) {
    // Ambil simpul berikutnya
    const o = queue.shift()
    if (!o || typeof o !== 'object') continue  // bukan objek: lewati
    if (!Array.isArray(o) && typeof o.role === 'string' && ['description', 'responsibilities', 'requirements'].some((k) => typeof o[k] === 'string')) return o  // simpul punya role dan salah satu dari description, responsibilities, requirements berupa teks: itu data lowongan Dealls
    // Masukkan anak simpul ke antrean
    queue.push(...(Array.isArray(o) ? o : Object.values(o)))
  }
  // Tidak ketemu
  return null
}

// Membuat JobDetail dari objek lowongan Dealls: tiga bagian terpisah (description, responsibilities, requirements) masing-masing HTML.
// Teks gabungan diberi judul "Deskripsi Pekerjaan" dan "Kualifikasi" sehingga extractRequirements dapat mengurai ulang butir syarat dari teks yang
// tersimpan. Gaji dari salaryRange (start-end, IDR per bulan). Tanpa satu pun bagian -> null.
function detailFromDeallsNode(node: any): JobDetail | null {
  // Ubah nilai apa pun menjadi teks
  const asStr = (v: unknown) => (typeof v === 'string' ? v : '')
  // Teks pengantar
  const intro = descriptionToText(asStr(node.description))
  // Teks tanggung jawab
  const resp = descriptionToText(asStr(node.responsibilities))
  // Teks kualifikasi
  const req = descriptionToText(asStr(node.requirements))
  if (!intro && !resp && !req) return null  // semua kosong: tidak ada detail
  // Judul bagian mengikuti tampilan situs ("Deskripsi Pekerjaan", "Kualifikasi") supaya teksnya terbaca dan
  // butir syarat tetap bisa diurai ulang dari teks yang tersimpan.
  const text = [intro, resp && `Deskripsi Pekerjaan\n${resp}`, req && `Kualifikasi\n${req}`].filter(Boolean).join('\n')
  // Rentang gaji Dealls
  const sr = node.salaryRange
  return {  // susun detail lowongan
    descriptionHtml: [asStr(node.description), asStr(node.responsibilities), asStr(node.requirements)].filter(Boolean).join(''),  // HTML gabungan tiga bagian
    descriptionText: text.length > MAX_DESCRIPTION_CHARS ? text.slice(0, MAX_DESCRIPTION_CHARS).trimEnd() : text,  // teks dipotong sampai batas karakter
    requirements: req ? extractRequirements(`Kualifikasi\n${req}`) : [],  // persyaratan diambil dari bagian kualifikasi
    salary: sr && typeof sr === 'object' ? sanitizeSalary({ min: sr.start, max: sr.end, currency: 'IDR', period: 'month' }) : null,  // gaji rupiah per bulan; Dealls tidak menyebut mata uang dan periode, jadi IDR dan bulan diasumsikan
    skills: [],  // Dealls tidak menyediakan skill terpisah
  }
}

// Memeriksa tanda "ditutup" pada halaman. JobStreet: job.isExpired === true atau status "expired". Dealls: node.closed === true atau status
// cocok /^(closed|inactive|expired|archived)$/i. Platform atau halaman yang tidak dikenali -> false (tidak pernah dianggap ditutup tanpa tanda jelas).
/**
 * Apakah halaman lowongan menyatakan lowongannya sudah ditutup. Situs tetap menjawab HTTP 200 untuk lowongan seperti
 * ini, jadi kode status saja tidak cukup. Diperiksa 20 November 2026 pada halaman asli:
 *  - JobStreet: jobdetails.result.job.isExpired true dan status "Expired" (lowongan aktif: false dan "Active").
 *  - Dealls: objek lowongan di __NEXT_DATA__ punya closed false dan status "active" saat masih dibuka.
 * Hanya tanda yang jelas yang dipakai. Halaman yang tidak dikenali tidak pernah dianggap ditutup.
 */
export function isClosedJobPage(platform: string, html: string): boolean {
  if (platform === 'jobstreet') {  // platform Jobstreet
    // Baca data Seek
    const job = parseSeekReduxData(html)?.jobdetails?.result?.job
    if (!job || typeof job !== 'object') return false  // data tidak ada: anggap belum ditutup
    // Ditutup bila isExpired benar atau status expired
    return job.isExpired === true || (typeof job.status === 'string' && job.status.toLowerCase() === 'expired')
  }
  if (platform === 'dealls') {  // platform Dealls
    // Cari simpul lowongan di data Next.js
    const node = findDeallsJob(parseNextData(html))
    if (!node) return false  // tidak ketemu: anggap belum ditutup
    // Ditutup bila closed benar atau status closed, inactive, expired, atau archived
    return node.closed === true || (typeof node.status === 'string' && /^(closed|inactive|expired|archived)$/i.test(node.status))
  }
  // Platform lain: belum ketahuan ditutup
  return false
}

/**
 * Mengurai satu halaman lowongan menurut platformnya. Urutan upaya:
 *   1. JobStreet: SEEK_REDUX_DATA (paling lengkap). Bila berhasil, selesai.
 *   2. Dealls: __NEXT_DATA__ (syarat dan tanggung jawab terpisah); gaji dan skill dilengkapi dari JSON-LD bila ada.
 *   3. Cadangan umum: JSON-LD JobPosting.
 * Nilai kembali: JobDetail atau null bila tidak ada pola yang dikenali. `??=` mengisi hanya bila nilainya masih null/undefined.
 */
/** Urai satu halaman lowongan menurut platformnya. null bila isinya tidak bisa dikenali. */
export function parseJobPage(platform: string, html: string): JobDetail | null {
  if (platform === 'jobstreet') {  // Jobstreet: coba data Seek lebih dulu
    // Urai data Seek
    const seek = parseSeekReduxData(html)
    // Susun detail dari data Seek
    const fromSeek = seek ? detailFromSeek(seek) : null
    if (fromSeek) return fromSeek  // data Seek cukup: pakai
  }
  // JSON-LD sebagai cadangan untuk semua platform
  const ld = parseJsonLdJobPosting(html)
  if (platform === 'dealls') {  // Dealls: pakai data Next.js
    // Dealls menyajikan syarat dan tanggung jawab terpisah di __NEXT_DATA__; JSON-LD hanya teks gabungan tanpa judul.
    const next = findDeallsJob(parseNextData(html))
    // Susun detail dari simpul Dealls
    const fromNext = next ? detailFromDeallsNode(next) : null
    if (fromNext) {  // ada hasil
      if (ld) {  // JSON-LD ikut ada
        // Gaji belum ada: ambil dari JSON-LD
        fromNext.salary ??= salaryFromBaseSalary(ld.baseSalary)
        // Skill diambil dari JSON-LD
        fromNext.skills = cleanSkills(ld.skills)
      }
      // Kembalikan hasil Dealls
      return fromNext
    }
  }
  // Pakai JSON-LD bila ada, kalau tidak null
  return ld ? detailFromJsonLd(ld) : null
}

// ---------------------------------------------------------------------------------------------------------
// Ambil halaman
// ---------------------------------------------------------------------------------------------------------

/**
 * Membaca isi respons HTTP sebagai teks tetapi menolak (null) bila lebih besar dari maxBytes.
 * Langkah: (1) bila header content-length melebihi batas, batalkan body dan kembalikan null; (2) bila body tidak bisa di-stream, baca langsung dan
 * bandingkan panjangnya; (3) selain itu baca potongan demi potongan (stream reader), hitung total byte, batalkan bila melewati batas, lalu
 * susun semua potongan menjadi satu Uint8Array dan decode sebagai UTF-8.
 * Kalau diubah: tanpa batas ini, halaman yang sangat besar dapat menghabiskan memori server.
 */
/** Baca isi respons sampai batas byte; null bila melebihi batas. */
async function readLimited(res: Response, maxBytes: number): Promise<string | null> {
  // Ukuran yang diumumkan server
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {  // lebih besar dari batas
    // Hentikan unduhan
    await res.body?.cancel().catch(() => {})
    return null  // tolak
  }
  if (!res.body) {  // tanpa stream: baca sekaligus
    // Baca seluruh teks
    const t = await res.text()
    // Tolak bila melebihi batas
    return t.length > maxBytes ? null : t
  }
  // Baca bertahap lewat stream
  const reader = res.body.getReader()
  // Potongan data yang sudah terbaca
  const chunks: Uint8Array[] = []
  // Total byte yang sudah terbaca
  let total = 0
  for (;;) {  // ulang sampai selesai
    // Baca satu potongan
    const { done, value } = await reader.read()
    if (done) break  // sudah habis
    // Tambahkan ukuran potongan
    total += value.byteLength
    if (total > maxBytes) {  // melebihi batas selama dibaca
      // Hentikan unduhan
      await reader.cancel().catch(() => {})
      // Tolak
      return null
    }
    // Simpan potongan
    chunks.push(value)
  }
  // Gabungkan semua potongan jadi satu buffer
  const buf = new Uint8Array(total)
  // Posisi tulis
  let off = 0
  for (const c of chunks) {  // salin tiap potongan
    // Tulis potongan di posisi saat ini
    buf.set(c, off)
    // Geser posisi
    off += c.byteLength
  }
  // Decode sebagai teks UTF-8
  return new TextDecoder('utf-8').decode(buf)
}

/**
 * Mengunduh HTML satu halaman dengan pengamanan: redirect manual, cek host tiap lompatan, cek DNS, batas waktu, batas ukuran.
 * Parameter: platform, start (URL awal), fetchImpl (fungsi fetch; bisa diganti tiruan di tes), timeoutMs, maxBytes, dnsLookup (opsional).
 * Nilai kembali: { ok:true, html } atau { ok:false, reason }.
 * Langkah per lompatan (maks MAX_REDIRECTS + 1 permintaan):
 *   1. Bila fetch nyata (atau dnsLookup disuntikkan), verifikasi DNS host tidak mengarah ke IP privat. Gagal -> 'unsupported' (bila IP privat) atau 'failed'.
 *   2. fetch dengan redirect: 'manual' (kita yang memutuskan boleh tidaknya mengikuti).
 *   3. Status 3xx: ambil header Location, cek isAllowed terhadap host tujuan SEBELUM diikuti; bila tidak diizinkan -> 'unsupported'.
 *   4. 404 atau 410 -> 'gone'. Status lain bukan 2xx -> 'failed'.
 *   5. 2xx: baca isi dengan readLimited.
 * Galat jaringan dan timeout (AbortSignal.timeout) ditangkap -> 'failed'. Lebih dari MAX_REDIRECTS lompatan -> 'failed'.
 */
async function getPage(
  platform: string,  // platform: jobstreet atau dealls
  start: URL,  // URL awal
  fetchImpl: typeof fetch,  // fungsi fetch (bisa diganti saat tes)
  timeoutMs: number,  // batas waktu
  maxBytes: number,  // batas ukuran
  dnsLookup?: DnsLookupFn,  // fungsi pencarian DNS (opsional, untuk tes)
): Promise<{ ok: boolean; html?: string; reason?: DetailFailure }> {  // hasil: berhasil dengan HTML, atau gagal dengan alasan
  // AbortSignal.timeout(ms) = sinyal yang otomatis membatalkan fetch setelah ms milidetik. Satu sinyal dipakai untuk seluruh rangkaian lompatan.
  const signal = AbortSignal.timeout(timeoutMs)
  // URL yang sedang diminta, berubah bila ada pengalihan
  let url = start
  try {  // tangkap semua galat jaringan
    // Satu putaran = satu permintaan HTTP. Redirect diikuti dengan `continue` setelah mengganti `url`.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Cek DNS hanya bila memakai fetch bawaan (jaringan nyata) atau resolver DNS disuntikkan. Tes yang memakai fetch palsu tidak memerlukan jaringan sehingga dilewati.
      // Cek DNS rebinding sebelum setiap hop HTTP pada fetch nyata (atau bila dnsLookup disuntikkan di tes).
      if (dnsLookup || fetchImpl === fetch) {
        // Periksa DNS: tolak bila host mengarah ke alamat IP privat (mencegah permintaan ke jaringan dalam)
        const dnsCheck = await verifyPublicUrlDns(url.href, { lookup: dnsLookup, timeoutMs: Math.min(timeoutMs, 4_000) })
        if (!dnsCheck.ok) {  // DNS tidak lolos
          // Alamat privat dianggap tidak didukung; gagal DNS lain dianggap gagal sementara
          return { ok: false, reason: dnsCheck.reason === 'private_ip_resolved' ? 'unsupported' : 'failed' }
        }
      }
      // `redirect: 'manual'` = jangan ikuti redirect otomatis; kita periksa sendiri host tujuannya. Header meniru browser dan meminta HTML berbahasa Indonesia/Inggris.
      const res = await fetchImpl(url.href, {
        redirect: 'manual',  // jangan ikuti pengalihan otomatis, setiap lompatan diperiksa sendiri
        signal,  // batas waktu keseluruhan
        headers: {  // header permintaan
          'User-Agent': BROWSER_LIKE_USER_AGENT,  // User-Agent mirip browser
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',  // jenis konten yang diterima
          'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',  // bahasa yang diutamakan
        },
      })
      // Status 3xx = redirect. `new URL(loc, url)` menyelesaikan URL relatif terhadap URL saat ini. Body dibatalkan agar koneksi dibebaskan.
      if (res.status >= 300 && res.status < 400) {  // status 3xx: pengalihan
        // Alamat tujuan pengalihan
        const loc = res.headers.get('location')
        // Buang isi respons
        await res.body?.cancel().catch(() => {})
        if (!loc) return { ok: false, reason: 'failed' }  // tanpa alamat tujuan: gagal
        // Buat URL tujuan, relatif terhadap URL saat ini
        const next = new URL(loc, url)
        // Host tujuan dicek SEBELUM diikuti: redirect ke host lain tidak pernah diminta.
        if (!isAllowed(platform, next)) return { ok: false, reason: 'unsupported' }
        // Pindah ke URL tujuan
        url = next
        continue  // minta lagi di URL baru
      }
      if (res.status === 404 || res.status === 410) {  // 404 atau 410: halaman sudah hilang
        // Buang isi respons
        await res.body?.cancel().catch(() => {})
        // JobStreet dan Dealls menjawab 404 untuk lowongan yang sudah dihapus (dicek 20 November 2026).
        return { ok: false, reason: 'gone' }
      }
      if (!res.ok) {  // status lain yang bukan sukses: gagal
        // Buang isi respons
        await res.body?.cancel().catch(() => {})
        // Gagal sementara, dicoba lagi nanti
        return { ok: false, reason: 'failed' }
      }
      // Hanya sampai di sini bila status 2xx. Isi terlalu besar -> readLimited mengembalikan null -> 'failed'.
      const html = await readLimited(res, maxBytes)
      // Gagal bila melebihi batas ukuran, kalau tidak kembalikan HTML
      return html === null ? { ok: false, reason: 'failed' } : { ok: true, html }
    }
    // Terlalu banyak pengalihan: gagal
    return { ok: false, reason: 'failed' }
  } catch {  // galat jaringan atau waktu habis
    // Gagal sementara
    return { ok: false, reason: 'failed' }
  }
}

/**
 * Mengambil dan mengurai detail satu lowongan, mengembalikan alasan kegagalan (dipakai enrichJob untuk pesan ke pengguna).
 * Parameter: platform, url, fetchImpl (bawaan fetch global), opts. Nilai kembali: DetailResult { ok, detail? | reason? }.
 * Langkah: (1) normalkan nama platform; (2) parse URL (rusak -> 'unsupported'); (3) isAllowed (host di luar daftar putih -> 'unsupported');
 * (4) getPage; (5) bila halaman menyatakan ditutup -> 'gone'; (6) parseJobPage; tidak dikenali -> 'not_found'.
 */
/** Seperti fetchJobDetail, tetapi mengembalikan alasan kegagalan (dipakai enrichJob untuk pesan ke pengguna). */
export async function fetchJobDetailResult(
  platform: string,  // platform: jobstreet atau dealls
  url: string,  // URL halaman lowongan
  fetchImpl: typeof fetch = fetch,  // fungsi fetch (bisa diganti saat tes)
  opts: FetchDetailOptions = {},  // opsi batas waktu dan ukuran
): Promise<DetailResult> {  // hasil: berhasil dengan detail, atau gagal dengan alasan
  // Platform dalam huruf kecil
  const p = String(platform ?? '').toLowerCase()
  // Objek URL
  let u: URL
  try {  // coba urai URL
    // Urai URL
    u = new URL(url)
  } catch {  // URL tidak valid
    // Tidak didukung
    return { ok: false, reason: 'unsupported' }
  }
  // Host harus ada di daftar yang diizinkan
  if (!isAllowed(p, u)) return { ok: false, reason: 'unsupported' }

  // Ambil halaman, dengan batas waktu dan ukuran bawaan bila tidak diisi
  const page = await getPage(p, u, fetchImpl, opts.timeoutMs ?? DETAIL_TIMEOUT_MS, opts.maxBytes ?? DETAIL_MAX_BYTES, opts.dnsLookup)
  // Gagal ambil: teruskan alasannya
  if (!page.ok) return { ok: false, reason: page.reason }
  // Lowongan sudah ditutup: gone
  if (isClosedJobPage(p, page.html)) return { ok: false, reason: 'gone' }
  // Urai detail dari halaman
  const detail = parseJobPage(p, page.html)
  // Detail ada: berhasil; tidak ada: not_found
  return detail ? { ok: true, detail } : { ok: false, reason: 'not_found' }
}

// Versi sederhana fetchJobDetailResult: mengembalikan JobDetail atau null (alasan kegagalan dibuang). Dipakai pemanggil yang hanya butuh ada/tidaknya detail.
/** Ambil dan urai detail satu lowongan; null bila platform/host tidak didukung atau halaman gagal diambil/dikenali. */
export async function fetchJobDetail(
  platform: string,  // platform: jobstreet atau dealls
  url: string,  // URL halaman lowongan
  fetchImpl: typeof fetch = fetch,  // fungsi fetch (bisa diganti saat tes)
  opts: FetchDetailOptions = {},  // opsi batas waktu dan ukuran
): Promise<JobDetail | null> {  // hasil: detail atau null
  // Ambil hasil lengkap
  const r = await fetchJobDetailResult(platform, url, fetchImpl, opts)
  // Hanya detail yang dikembalikan; alasan gagal dibuang
  return r.ok ? r.detail : null
}

// ---------------------------------------------------------------------------------------------------------
// enrichJob
// ---------------------------------------------------------------------------------------------------------

// Kamus pesan hasil enrichJob (bahasa Indonesia, aman ditampilkan ke pengguna). `as const` membuat nilainya menjadi tipe literal tetap.
// Tes dan pemanggil membandingkan `reason` dengan nilai ini.
export const ENRICH_REASONS = {
  complete: 'sudah lengkap',  // sudah lengkap, tidak perlu diambil
  unsupported: 'situs tidak didukung',  // situs asal tidak didukung
  detailNotFound: 'detail tidak ditemukan',  // detail tidak ditemukan di halaman
  fetchFailed: 'gagal mengambil detail',  // gagal mengambil halaman
  nothingNew: 'tidak ada data baru',  // halaman dibaca tetapi tidak ada yang lebih baik
  updated: 'detail lowongan diperbarui',  // detail berhasil diperbarui
  saveFailed: 'gagal menyimpan detail',  // gagal menyimpan ke database
  jobNotFound: 'lowongan tidak ditemukan',  // baris lowongan tidak ada
  readFailed: 'gagal membaca lowongan',  // gagal membaca baris lowongan
  closed: 'lowongan sudah ditutup di situs asal',  // lowongan sudah ditutup di situs asal
} as const  // nilai tetap

// Nilai kolom jobs.status untuk lowongan yang sudah ditutup. Dipakai juga di job-detail-ingest.service.ts untuk melewati lowongan tertutup.
/** Nilai jobs.status untuk lowongan yang sudah ditutup (nilai yang sudah dipakai di tabel). Daftar lowongan hanya memuat 'active'. */
export const CLOSED_JOB_STATUS = 'closed'

// Ketergantungan yang bisa disuntikkan (dependency injection) ke enrichJob: fetchImpl (fetch pengganti), now (jam pengganti), timeoutMs, maxBytes,
// userId (bila diisi, lowongan privat milik orang lain dianggap tidak ditemukan).
export interface EnrichDeps {
  fetchImpl?: typeof fetch  // fungsi fetch pengganti untuk tes
  now?: () => Date  // jam pengganti untuk tes
  timeoutMs?: number  // batas waktu
  maxBytes?: number  // batas ukuran
  /** Pemilik sesi pemanggil: bila diberikan, lowongan privat milik pengguna lain ditolak sebagai not_found (404). */
  userId?: string
}

// Hasil enrichJob: job (baris terbaru atau null), enriched (ada perubahan tersimpan?), reason (teks), status ('ok' | 'not_found' | 'error').
// Route mengubah status ini menjadi kode HTTP: not_found -> 404, error -> 500, ok -> 200.
export interface EnrichResult {
  /** Baris `jobs` terbaru (utuh), null bila lowongan tidak ada. */
  job: Record<string, any> | null
  enriched: boolean  // true bila ada kolom yang diperbarui
  /** Penjelasan singkat berbahasa Indonesia, aman ditampilkan ke pengguna. */
  reason: string
  /** ok = lowongan ada (enriched menyatakan ada perubahan atau tidak); not_found = tidak ada; error = gagal baca DB. */
  status: 'ok' | 'not_found' | 'error'
}

// Mengubah nilai kolom jsonb `requirements` menjadi array string bersih: hanya string tak kosong, di-trim. Bukan array -> [].
/** Nilai kolom jsonb `requirements` -> larik string. */
export function requirementsList(v: unknown): string[] {
  // Ambil hanya butir berupa teks tidak kosong, dengan spasi dirapikan
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []
}

// "Syarat nyata" = ada isinya DAN bukan sekadar daftar tag skill. Daftar tag: setiap butir <= 30 karakter dan <= 3 kata (khas tag Dealls).
// `every` = benar bila SEMUA butir memenuhi; di-negasi (!) berarti ada minimal satu butir yang lebih panjang.
/**
 * Syarat "nyata" = ada isinya dan bukan sekadar daftar tag (semua butir paling banyak 3 kata dan 30 karakter,
 * seperti nama skill dari Dealls). Daftar tag boleh diganti butir syarat yang diurai dari halaman lowongan.
 */
export function hasRealRequirements(items: string[]): boolean {
  // Nyata bila ada butir dan tidak semuanya pendek (30 huruf atau kurang dan 3 kata atau kurang, seperti tag)
  return items.length > 0 && !items.every((i) => i.length <= 30 && wordCount(i) <= 3)
}

// Dua daftar sama bila panjangnya sama dan setiap elemen pada indeks yang sama sama. Dipakai agar tidak menulis ulang syarat yang tidak berubah.
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])

// Ambang kelengkapan: deskripsi >= 600 karakter (ditambah syarat nyata) dianggap lengkap.
// STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
/** Deskripsi sependek ini atau lebih (dan syarat nyata) dianggap detail lengkap; di bawahnya baris masih ringkasan hasil pencarian. */
export const DETAIL_COMPLETE_MIN_DESCRIPTION = 600

// Tuple nilai detail_state yang sah. `as const` membuatnya tuple read-only dengan tipe literal ('pending' | 'complete' | 'unavailable'), bukan string[] biasa.
/**
 * Nilai kolom `jobs.detail_state` (migrasi DRAFT_2026-12-04_jobs_detail_state.sql). Kolomnya boleh belum ada di skema live;
 * kode hanya menulisnya bila kolom itu ikut terbaca di baris (select '*'), jadi skema lama tidak pernah menerima kolom asing.
 *  - pending     : halaman lowongan belum dibaca. Skor kecocokan di kartu masih perkiraan dari ringkasan pencarian.
 *  - complete    : halaman sudah dibaca dan semua yang tersedia di sana sudah tersimpan (atau baris sudah lengkap sejak awal).
 *  - unavailable : halaman tidak bisa dibaca (dihapus, tidak dikenali, atau situsnya tidak didukung). Tidak dicoba otomatis lagi.
 */
export const DETAIL_STATES = ['pending', 'complete', 'unavailable'] as const
// Tipe turunan: `(typeof DETAIL_STATES)[number]` = gabungan (union) semua elemen tuple, yaitu 'pending' | 'complete' | 'unavailable'.
export type DetailState = (typeof DETAIL_STATES)[number]

// Satu aturan "detail sudah lengkap": deskripsi string berpanjang >= 600 DAN ada syarat nyata. Dipakai enrichJob, job-ingest, dan job-detail-ingest.
/**
 * Baris `jobs` yang detailnya sudah lengkap: deskripsi cukup panjang DAN ada syarat nyata (bukan sekadar daftar tag).
 * Satu aturan untuk enrichJob, penyimpanan hasil pencarian, dan pemilihan lowongan yang perlu dilengkapi.
 */
export function isDetailComplete(row: { description?: unknown; requirements?: unknown }): boolean {
  // Deskripsi sebagai teks
  const description = typeof row.description === 'string' ? row.description : ''
  // Lengkap bila deskripsi cukup panjang dan persyaratan nyata
  return description.length >= DETAIL_COMPLETE_MIN_DESCRIPTION && hasRealRequirements(requirementsList(row.requirements))
}

/**
 * FUNGSI UTAMA: melengkapi satu baris `jobs` dari halaman lowongan aslinya.
 * Parameter: db (klien Supabase hak penuh), jobId (UUID baris jobs), deps (penyuntik tes, userId pemanggil).
 * Nilai kembali: Promise<EnrichResult>. Tidak melempar galat untuk kasus wajar; galat DB dikembalikan sebagai status 'error'.
 * Langkah kerja:
 *   1. Baca baris `jobs` (SELECT * WHERE id = jobId). Kode 22P02 (id bukan UUID) = tidak ada -> 'not_found'; galat lain -> 'error'.
 *   2. Tidak ada baris, atau lowongan privat milik orang lain -> 'not_found' (tidak membocorkan keberadaan).
 *   3. Status 'closed' -> kembalikan apa adanya.
 *   4. Tentukan platform dari external_url (cadangan: kolom platform_source). Bukan JobStreet/Dealls atau tanpa URL -> tidak didukung.
 *   5. Ambil halaman (fetchJobDetailResult). Bila 'gone': ubah status menjadi 'closed' dan detail_state 'unavailable'.
 *   6. Bila baris sudah lengkap sejak awal: hanya tandai detail_state 'complete' (halaman tetap dibaca sekali untuk cek ditutup).
 *   7. Gagal baca: 'unsupported'/'not_found' ditandai 'unavailable'; gagal sementara (jaringan/5xx) tidak mengubah apa pun agar dicoba lagi.
 *   8. Susun `patch` hanya dari bidang yang lebih baik: deskripsi bila lebih panjang; syarat bila yang lama belum "nyata" (cadangan: skill sebagai syarat);
 *      gaji bila salary_min dan salary_max masih kosong.
 *   9. patch kosong -> tandai 'complete' dengan alasan "tidak ada data baru". Selain itu UPDATE jobs SET ... WHERE id = jobId lalu kembalikan baris baru.
 * Efek samping: permintaan HTTP ke JobStreet/Dealls; UPDATE pada tabel jobs (description, requirements, salary_*, status, detail_state, updated_at).
 * Kalau diubah: mengganti `>` pada perbandingan panjang deskripsi menjadi tanpa syarat membuat deskripsi bagus bisa tertimpa yang lebih pendek.
 */
export async function enrichJob(db: SupabaseClient, jobId: string, deps: EnrichDeps = {}): Promise<EnrichResult> {
  // Alias pendek untuk kamus pesan; `fail` membuat hasil kegagalan tanpa baris (job: null).
  const R = ENRICH_REASONS
  // Pembuat hasil gagal tanpa baris lowongan
  const fail = (status: EnrichResult['status'], reason: string): EnrichResult => ({ job: null, enriched: false, reason, status })

  // Baris lowongan hasil baca
  let row: Record<string, any> | null
  try {  // baca dari database
    // Padanan SQL: SELECT * FROM jobs WHERE id = :jobId LIMIT 1. maybeSingle() = satu baris atau null tanpa galat bila tidak ada.
    const { data, error } = await db.from('jobs').select('*').eq('id', jobId).maybeSingle()
    // 22P02 = id bukan UUID: lowongan seperti itu pasti tidak ada.
    if (error) return error.code === '22P02' ? fail('not_found', R.jobNotFound) : fail('error', R.readFailed)
    // Simpan baris hasil baca
    row = data
  } catch {  // galat tak terduga
    // Gagal baca
    return fail('error', R.readFailed)
  }
  // Baris tidak ada: tidak ditemukan
  if (!row) return fail('not_found', R.jobNotFound)
  // Hanya diperiksa bila pemanggil menyertakan userId (route /enrich selalu menyertakan; antrean latar dan backfill tidak). Lowongan privat milik orang lain
  // diperlakukan seperti tidak ada.
  if (deps.userId !== undefined && !isJobAccessibleToUser(row, deps.userId)) {
    // Lowongan privat milik orang lain: pura-pura tidak ada
    return fail('not_found', R.jobNotFound)
  }

  // Pembantu: hasil "tidak ada perubahan" (enriched false) dengan baris saat ini dan status 'ok'.
  const unchanged = (reason: string): EnrichResult => ({ job: row, enriched: false, reason, status: 'ok' })
  // Lowongan yang sudah ditutup tidak dibaca ulang.
  if (row.status === CLOSED_JOB_STATUS) return unchanged(R.closed)

  // Deskripsi yang tersimpan
  const description = typeof row.description === 'string' ? row.description : ''
  // Persyaratan yang tersimpan
  const currentReqs = requirementsList(row.requirements)
  // `complete` = baris sudah lengkap sejak awal (deskripsi cukup panjang dan syarat nyata).
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  const complete = isDetailComplete(row)

  // Operator `in` memeriksa apakah kunci ada pada objek baris. Kolom detail_state mungkin belum ada di database yang belum dimigrasi;
  // kode menulisnya hanya bila ada, supaya skema lama tidak error.
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  // detail_state hanya ditulis bila kolomnya ada di baris yang terbaca. Skema live sebelum migrasi tidak punya kolom itu, dan
  // menulisnya akan menggagalkan seluruh pembaruan detail.
  const hasStateColumn = 'detail_state' in row
  // Menyimpan perubahan ke tabel jobs. Tanpa kolom detail_state: UPDATE biasa. Dengan kolom: sertakan detail_state; bila server menolak karena kolom
  // itu tidak dikenal (kode PGRST204 atau 42703 dan pesan menyebut detail_state), ulangi tanpa kolom itu. Padanan SQL: UPDATE jobs SET ... WHERE id = :jobId RETURNING *.
  const saveDetail = async (patch: Record<string, unknown>, state: DetailState) => {
    // `update(values).eq('id', jobId).select('*').maybeSingle()` = UPDATE lalu minta baris hasilnya kembali (RETURNING *).
    const save = (values: Record<string, unknown>) => db.from('jobs').update(values).eq('id', jobId).select('*').maybeSingle()
    if (!hasStateColumn) return save(patch)  // tanpa kolom detail_state: simpan biasa

    // PostgREST dapat membaca kolom lewat select('*') saat cache skema untuk PATCH masih lama.
    const result = await save({ ...patch, detail_state: state })
    // Ambil galat dari hasil
    const { error } = result
    if (error && (error.code === 'PGRST204' || error.code === '42703') && /detail_state/i.test(error.message)) {  // galat kolom detail_state tidak dikenal
      // Ulangi simpan tanpa kolom itu
      return save(patch)
    }
    // Kembalikan hasil
    return result
  }

  // Hanya memperbarui penanda detail_state (isi lowongan tidak diubah). Tidak ada kolom atau nilainya sudah sama -> tidak menulis apa pun. Kegagalan menyimpan penanda
  // diabaikan (hasil tetap dianggap berhasil) karena yang terpenting isi lowongan.
  const stateOnly = async (state: DetailState, reason: string): Promise<EnrichResult> => {
    if (!hasStateColumn || row.detail_state === state) return unchanged(reason)  // tanpa kolom atau nilai sudah sama: tidak menulis apa pun
    // Gagal menyimpan penanda tidak boleh mengubah hasil: isi lowongan tidak berubah, hanya catatan kemajuannya.
    const { error } = await db.from('jobs').update({ detail_state: state }).eq('id', jobId)
    // Gagal simpan penanda diabaikan; berhasil mengembalikan baris dengan penanda baru
    return error ? unchanged(reason) : { job: { ...row, detail_state: state }, enriched: false, reason, status: 'ok' }
  }

  // Platform dari host URL; cadangan: kolom platform_source (huruf kecil). `supported` = ada URL dan platformnya ada di DETAIL_HOSTS.
  const platform = platformForUrl(row.external_url) ?? String(row.platform_source ?? '').toLowerCase()
  // Didukung bila ada URL dan platformnya dikenal
  const supported = Boolean(row.external_url && DETAIL_HOSTS[platform])
  // Tidak didukung: kembalikan baris apa adanya
  if (!supported) return unchanged(complete ? R.complete : R.unsupported)
  // Baris yang sudah lengkap tetap diambil satu kali: halamannya dipakai untuk mengecek apakah lowongan sudah ditutup.

  // Satu-satunya titik jaringan di enrichJob. deps.fetchImpl ?? fetch = pakai penyuntik tes bila ada, kalau tidak fetch global.
  const res = await fetchJobDetailResult(platform, row.external_url, deps.fetchImpl ?? fetch, {
    timeoutMs: deps.timeoutMs,  // batas waktu
    maxBytes: deps.maxBytes,  // batas ukuran
  })
  // Lowongan sudah ditutup di situs asal: ubah jobs.status menjadi 'closed' (dan detail_state 'unavailable').
  // STATUS BL-005: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  if (!res.ok && res.reason === 'gone') {
    // `deps.now?.() ?? new Date()` = pakai jam suntikan bila ada, kalau tidak waktu sekarang; `.toISOString()` = teks ISO 8601 untuk kolom timestamp.
    // Ditandai ditutup supaya tidak tampil lagi di daftar lowongan dan tidak dilamar. Hanya satu baris ini yang diubah.
    const patch = { status: CLOSED_JOB_STATUS, updated_at: (deps.now?.() ?? new Date()).toISOString() }
    // Simpan status ditutup dan penanda unavailable
    const { data: saved, error: upErr } = await saveDetail(patch, 'unavailable')
    // Gagal simpan: pakai baris lama; berhasil: baris baru
    return { job: upErr ? row : (saved ?? { ...row, ...patch }), enriched: false, reason: R.closed, status: 'ok' }
  }
  // Baris sudah lengkap: tidak ada yang perlu ditimpa; cukup tandai 'complete'. (Halaman tetap dibaca di atas hanya untuk mendeteksi lowongan tertutup.)
  if (complete) return stateOnly('complete', R.complete)
  if (!res.ok) {  // gagal ambil halaman
    // Gagal sementara (jaringan, HTTP 5xx) tidak mengubah penanda: dicoba lagi lain kali. Halaman yang tidak ada atau tidak dikenali ditandai tak tersedia.
    if (res.reason === 'unsupported') return stateOnly('unavailable', R.unsupported)
    // Halaman tidak ada: tandai unavailable
    if (res.reason === 'not_found') return stateOnly('unavailable', R.detailNotFound)
    // Gagal sementara: tidak mengubah apa pun
    return unchanged(R.fetchFailed)
  }
  // `!` (non-null assertion): di titik ini res.ok pasti true sehingga detail pasti terisi (tipe DetailResult longgar karena tsconfig tidak strict).
  const detail = res.detail!

  // `patch` dikumpulkan sedikit demi sedikit; hanya bidang yang lebih baik masuk. Deskripsi baru hanya dipakai bila lebih panjang dari yang lama.
  const patch: Record<string, any> = {}
  // Deskripsi baru dipakai bila lebih panjang
  if (detail.descriptionText.length > description.length) patch.description = detail.descriptionText

  // Syarat hanya diganti bila yang lama belum "nyata" (kosong atau sekadar tag). Prioritas: syarat hasil urai halaman (bila berbeda dari yang lama);
  // bila halaman tidak punya syarat dan syarat lama kosong, pakai daftar skill sebagai pengganti.
  if (!hasRealRequirements(currentReqs)) {
    if (detail.requirements.length > 0) {  // halaman punya persyaratan
      // Ganti bila daftarnya berbeda
      if (!sameList(detail.requirements, currentReqs)) patch.requirements = detail.requirements
    } else if (currentReqs.length === 0 && detail.skills.length > 0) {  // halaman tanpa persyaratan, tersimpan juga kosong, tetapi ada skill
      // Pakai skill sebagai persyaratan
      patch.requirements = detail.skills.slice(0, MAX_SKILLS)
    }
  }

  // Gaji diisi hanya bila kedua kolom gaji kosong (`== null` longgar: null atau undefined). Object.assign menyalin kolom salary_* hasil toDbSalary ke patch.
  if (row.salary_min == null && row.salary_max == null && detail.salary) Object.assign(patch, toDbSalary(detail.salary))

  // patch kosong = halaman sudah dibaca tetapi tidak ada yang lebih baik. Tetap ditandai 'complete' agar antrean tidak mengulang.
  // STATUS BL-022: SELESAI | unit+integrasi LOLOS (tests/job-detail-state-bl005.test.ts, tests/integration/detail-ingest-bl005.test.ts) | E2E LOLOS 2026-12-04 oleh Orchestrator-Neon (Dealls Dexa QA 0%->80% (4/5), SEVIMA -> 57% (4/7), detail-enrich 11/11 dilengkapi, bukti vault 51) | BEKU: jangan ubah
  // Halaman sudah dibaca: apa pun yang tersedia di sana sudah dipakai, jadi penandanya complete walau syaratnya memang kosong.
  if (Object.keys(patch).length === 0) return stateOnly('complete', R.nothingNew)
  // Catat waktu pembaruan
  patch.updated_at = (deps.now?.() ?? new Date()).toISOString()
  // Menyimpan perubahan sungguhan. Gagal menyimpan -> hasil 'tidak berubah' dengan pesan gagal menyimpan; sukses -> baris baru dan enriched true.
  const { data: saved, error: upErr } = await saveDetail(patch, 'complete')
  // Gagal simpan: baris tidak berubah
  if (upErr) return unchanged(R.saveFailed)
  // Berhasil: kembalikan baris baru
  return { job: saved ?? { ...row, ...patch }, enriched: true, reason: R.updated, status: 'ok' }
}
