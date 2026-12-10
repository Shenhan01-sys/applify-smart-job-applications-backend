/**
 * ============================================================================
 * off-portal-page-fetch.ts : membuka halaman lowongan (URL) dan membaca
 * metadatanya (judul, perusahaan, lokasi, deskripsi) dengan aman
 * ============================================================================
 *
 * PERAN FILE
 * Bila pengguna hanya menempel TAUTAN lowongan (tanpa teks), parser teks tidak
 * punya bahan untuk menebak judul dan perusahaan. File ini membuka halaman
 * publik tautan itu SATU kali lewat server Applify, lalu membaca data
 * terstruktur yang biasanya sudah disediakan situs lowongan: blok JSON-LD
 * bertipe `JobPosting` (standar schema.org untuk SEO Google), atau tag
 * OpenGraph (`og:title`, dst) dan tag `<title>`. Bagian pembaca HTML memakai
 * regex, bukan parser DOM.
 *
 * Karena server membuka alamat yang diberikan pengguna, ada risiko SSRF
 * (Server-Side Request Forgery: penyerang menyuruh server membuka alamat
 * internal seperti jaringan privat atau metadata cloud). Hampir separuh file
 * ini adalah lapisan pengamanan terhadap hal itu (lihat fetchPublicPageHtml).
 *
 * POSISI DI ALUR APPLIFY
 * - Pembuat: api/routes/jobs.ts memanggil `createJobPageFetcher()` saat
 *   jobRoutes diinisialisasi (hanya di produksi, yaitu bila tidak ada `db`
 *   suntikan tes). Fungsi hasilnya dipakai di route
 *   `POST /api/jobs/off-portal/parse` lewat opsi `pageFetch` untuk
 *   parseOffPortalPostingWithAi().
 * - Pemakai: services/off-portal-ingest.service.ts (fungsi enrichFromPage,
 *   dipanggil dari parseOffPortalPostingWithAi) memanggil fetcher itu hanya bila
 *   masukan berupa tautan saja atau teks tambahan sangat singkat (maksimal 160
 *   karakter selain tautan), judul belum terbaca, dan tautannya aman dibuka
 *   server (bukan LinkedIn/media sosial/WhatsApp).
 * - File ini memanggil: apply-channel.ts (isPublicHttpUrl) dan
 *   public-url-dns.service.ts (verifyPublicUrlDns, pemeriksaan DNS).
 * - Semua kegagalan menghasilkan `null`; pemanggil lalu memakai hasil parser
 *   teks saja.
 *
 * ANALOGI LARAVEL
 * Mirip membuat class helper yang memakai `Http::timeout(5)->get($url)` lalu
 * membaca tag meta dengan DOM crawler, tetapi dengan tambahan pagar keamanan
 * (cek DNS, batas redirect, batas ukuran) yang di Laravel harus ditulis sendiri.
 *
 * DAFTAR ISI
 * - PAGE_FETCH_TIMEOUT_MS / PAGE_FETCH_MAX_BYTES / PAGE_FETCH_MAX_REDIRECTS : batas keamanan
 * - PAGE_DESCRIPTION_MAX_CHARS, USER_AGENT : batas deskripsi + identitas pengunjung
 * - PageMetadataSource / JobPageMetadata / JobPageFetcher : tipe
 * - ENTITY_MAP, decodeHtmlEntities(), tidy(), htmlToPlainText() : pembersih HTML
 * - attr(), metaContent(), jsonLdBlocks() : pembaca tag HTML
 * - collectJobPostings(), asString(), organizationName(), placeToLocation(),
 *   locationFromPosting() : pembaca JSON-LD JobPosting
 * - splitTitleAndCompany()    : pecah "Role @ Company" menjadi dua bagian
 * - extractJobPageMetadata()  : gabungan: JSON-LD dulu, lalu OpenGraph/title
 * - PageFetchOptions, isSafePageFetchUrl(), readLimitedText(), fetchPublicPageHtml() : pengambil aman
 * - fetchJobPageMetadata(), createJobPageFetcher() : pembungkus akhir
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Apa itu SSRF dan bagaimana file ini mencegahnya?
 * J: Pengguna bisa menempel tautan ke alamat internal (mis. 127.0.0.1 atau
 *    169.254.169.254). Pencegahan berlapis: hanya https, tanpa user:password,
 *    tanpa port khusus, host harus publik (isPublicHttpUrl), DNS di-resolve
 *    dan SEMUA alamat IP-nya harus publik (verifyPublicUrlDns), serta redirect
 *    dikejar manual dengan validasi ulang tiap hop.
 * T: Kenapa redirect tidak dibiarkan otomatis oleh fetch?
 * J: Tautan publik bisa saja mengarahkan (302) ke alamat internal. Dengan
 *    `redirect: 'manual'`, tiap tujuan baru dicek ulang sebelum dibuka.
 * T: Bagaimana kalau situs memblokir bot atau halamannya sangat besar?
 * J: Status non-2xx, bukan HTML, melebihi 512 KB, atau melebihi 5 detik semua
 *    berujung `null` tanpa melempar galat; alur impor lanjut dengan teks saja.
 * T: Kenapa JSON-LD diutamakan daripada OpenGraph?
 * J: JSON-LD JobPosting berisi field terstruktur (judul, nama perusahaan,
 *    lokasi, tipe remote), sedangkan og:title hanyalah teks bebas yang harus
 *    ditebak pemisahnya ("Role - Company").
 */
// Pemeriksa URL publik (bukan IP lokal/privat, tanpa user:password, dll).
import { isPublicHttpUrl } from './apply-channel.js'
// verifyPublicUrlDns: meresolusi nama host lewat DNS dan memastikan semua alamat
// IP-nya publik (anti DNS rebinding). `DnsLookupFn` adalah tipe fungsi resolver
// yang bisa diganti saat tes. `type` pada import = hanya tipe, tidak ikut runtime.
import { verifyPublicUrlDns, type DnsLookupFn } from './public-url-dns.service.js'

// STATUS UAT-015: DIPERBAIKI 2026-12-05 | unit+integrasi LOLOS (tests/off-portal-page-fetch.test.ts, tests/off-portal-extract.test.ts) | E2E BELUM
/**
 * Pembaca metadata halaman lowongan untuk Impor Link Off-Portal (UAT-015 a).
 *
 * Dipakai hanya bila pengguna menempel tautan saja (atau teks sangat singkat) sehingga judul, perusahaan, dan lokasi
 * belum terbaca dari teks. Server membuka halaman publiknya satu kali dan membaca, berurutan:
 *   1. JSON-LD `JobPosting` (title, hiringOrganization.name, jobLocation, jobLocationType, description);
 *   2. OpenGraph (`og:title`, `og:site_name`, `og:description`) dan `<title>`, termasuk pola
 *      "Role @ Company", "Role - Company", "Role at Company", "Role | Company".
 *
 * Keamanan (SSRF): hanya `https:`, tanpa userinfo atau port khusus, host harus lolos `isPublicHttpUrl`, DNS di-resolve dan
 * semua alamatnya harus publik (`verifyPublicUrlDns`) SEBELUM setiap hop, redirect dikejar manual (maksimal 3, tiap hop
 * divalidasi ulang), batas waktu 5 detik untuk seluruh rantai, dan isi respons paling banyak 512 KB.
 * Semua kegagalan (timeout, 403, diblokir, bukan HTML, terlalu besar) mengembalikan null: pemanggil jatuh ke parser teks.
 * Fungsi ini tidak pernah melempar.
 */

// Batas waktu SELURUH rantai pengambilan (termasuk redirect): 5 detik.
// Kalau dinaikkan, request /off-portal/parse bisa lebih lama menunggu situs lambat.
export const PAGE_FETCH_TIMEOUT_MS = 5_000
// Batas ukuran isi halaman: 512 KB (512 * 1024 byte). Mencegah server
// menampung halaman raksasa di memori.
export const PAGE_FETCH_MAX_BYTES = 512 * 1024
// Jumlah redirect maksimal yang diikuti (3). Tiap hop divalidasi ulang.
export const PAGE_FETCH_MAX_REDIRECTS = 3
// Batas panjang deskripsi hasil pembersihan HTML: 4000 karakter.
const PAGE_DESCRIPTION_MAX_CHARS = 4_000

// Nama pengunjung (User-Agent) yang dikirim ke situs lowongan: menyebut dirinya
// ApplifyBot dengan tautan situs Applify. Kebanyakan situs menolak
// permintaan tanpa User-Agent; versi "Mozilla/5.0 (compatible; ...)" adalah
// konvensi umum untuk bot yang jujur menyebut identitasnya.
const USER_AGENT = 'Mozilla/5.0 (compatible; ApplifyBot/1.0; +https://applify-smart-job-applications.vercel.app)'

// Asal data hasil baca: 'json-ld' (paling lengkap), 'opengraph', atau 'title'.
export type PageMetadataSource = 'json-ld' | 'opengraph' | 'title'

// Metadata lowongan hasil baca dari halaman. Semua field bisa null bila tidak
// ditemukan; `source` mencatat dari mana datanya.
export interface JobPageMetadata {
  title: string | null  // judul lowongan
  company: string | null  // nama perusahaan
  location: string | null  // lokasi
  description: string | null  // deskripsi (teks polos)
  source: PageMetadataSource  // asal data: json-ld, opengraph, atau title
}

// Tipe fungsi "pembaca halaman": menerima URL, mengembalikan Promise berisi
// metadata atau null. Dipakai sebagai dependency yang bisa disuntikkan
// (route dan tes memberi implementasi sendiri).
export type JobPageFetcher = (url: string) => Promise<JobPageMetadata | null>

// ───────────────────────────────────────────────────────────── ekstraksi HTML

// Tabel entitas HTML bernama yang dikenali dan padanan karakternya.
// `Record<string, string>` = objek dengan kunci string dan nilai string.
// Perhatikan: nbsp diubah menjadi spasi biasa, ndash dan mdash menjadi '-',
// kutip bengkok menjadi kutip lurus. Entitas di luar tabel dibiarkan apa adanya.
const ENTITY_MAP: Record<string, string> = {
  amp: '&',  // &amp; menjadi &
  lt: '<',  // &lt; menjadi <
  gt: '>',  // &gt; menjadi >
  quot: '"',  // &quot; menjadi tanda kutip ganda
  apos: "'",  // &apos; menjadi tanda kutip tunggal
  nbsp: ' ',  // &nbsp; menjadi spasi
  ndash: '-',  // &ndash; menjadi tanda hubung
  mdash: '-',  // &mdash; menjadi tanda hubung
  rsquo: "'",  // &rsquo; menjadi tanda kutip tunggal
  lsquo: "'",  // &lsquo; menjadi tanda kutip tunggal
  ldquo: '"',  // &ldquo; menjadi tanda kutip ganda
  rdquo: '"',  // &rdquo; menjadi tanda kutip ganda
}

/**
 * Mengubah entitas HTML (`&amp;`, `&#39;`, `&#x27;`, dst) menjadi karakter asli.
 *
 * @param input Teks yang mungkin mengandung entitas HTML.
 * @returns Teks dengan entitas yang dikenali sudah diganti.
 *
 * Langkah: regex mencari pola `&...;` lalu fungsi pengganti memutuskan:
 * - `#x...` atau `#123` (numerik): hitung kode karakter; bila bukan angka,
 *   <= 0, atau di atas 0x10FFFF (batas Unicode) diganti spasi; selain itu
 *   `String.fromCodePoint(kode)`, dibungkus try/catch;
 * - nama (`amp`, `quot`, ...): cari di ENTITY_MAP, bila tidak ada biarkan
 *   teks aslinya (`whole`).
 * Kalau diubah: menambah entri di ENTITY_MAP otomatis memperluas yang dikenali.
 */
export function decodeHtmlEntities(input: string): string {
  // Regex `/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi` dibaca: tanda `&`, lalu salah satu dari
  // (1) `#x` + angka heksadesimal, (2) `#` + angka desimal, (3) nama huruf,
  // diakhiri `;`. Flag g = semua kemunculan, i = tidak peka huruf besar.
  // Argumen callback: `whole` = seluruh kecocokan (mis. "&amp;"), `body` = isi
  // dalam tanda kurung (mis. "amp").
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    // Entitas angka (misalnya &#169; atau &#xA9;).
    if (body[0] === '#') {
      // body[1] adalah huruf sesudah '#': 'x'/'X' berarti heksadesimal (basis 16),
      // selain itu desimal (basis 10). `body.slice(2)` / `slice(1)` membuang awalan.
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      // Titik kode tidak valid atau di luar rentang Unicode: ganti dengan spasi.
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' '
      // try: fromCodePoint melempar galat bila titik kode tak sah.
      try {
        // Ubah titik kode menjadi karakter.
        return String.fromCodePoint(code)
      } catch {  // titik kode tak sah
        // Ganti dengan spasi.
        return ' '
      }
    }
    // `??`: bila nama tidak ada di tabel, kembalikan teks asli apa adanya.
    return ENTITY_MAP[body.toLowerCase()] ?? whole
  })
}

/**
 * Membersihkan potongan teks HTML menjadi satu baris teks polos.
 * Urutan: dekode entitas -> buang tag `<...>` (diganti spasi) -> rapatkan semua
 * spasi/baris baru menjadi satu spasi -> trim. Menerima null/undefined (hasilnya '').
 */
function tidy(value: string | null | undefined): string {
  // Dekode entitas HTML.
  return decodeHtmlEntities(String(value ?? ''))
    .replace(/<[^>]*>/g, ' ')  // buang semua tag (<...>)
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi pinggir
}

/**
 * Mengubah HTML deskripsi (dari JSON-LD atau og:description) menjadi teks
 * polos yang tetap mempertahankan jeda baris antar paragraf/butir.
 *
 * @param html     String HTML.
 * @param maxChars Panjang maksimal hasil (bawaan PAGE_DESCRIPTION_MAX_CHARS).
 * @returns Teks polos berbaris-baris.
 *
 * Langkah: (1) hapus blok <script>/<style> beserta isinya; (2) <br> menjadi
 * baris baru; (3) tag penutup blok (p, div, h1-h6, li, ul, ol, tr) menjadi
 * baris baru; (4) <li> menjadi awalan "- "; (5) sisa tag dibuang; (6) dekode
 * entitas; (7) rapikan spasi per baris, buang baris kosong; (8) potong ke maxChars.
 */
/** HTML deskripsi (JSON-LD / OG) menjadi teks polos dengan jeda baris di akhir blok. */
export function htmlToPlainText(html: string, maxChars: number = PAGE_DESCRIPTION_MAX_CHARS): string {
  // Ubah penutup blok menjadi baris baru sebelum tag dibuang.
  const withBreaks = html
    // Regex: `<(script|style)` tag pembuka; `[\s\S]*?` apa saja termasuk
    // baris baru, selazy mungkin (`*?` = ambil sesedikit mungkin); `<\/\1>` tag
    // penutup yang SAMA dengan yang dibuka (`\1` = referensi ke grup pertama).
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')  // <br> menjadi baris baru
    // `h[1-6]` = h1 sampai h6. Tag penutup blok menandai akhir paragraf/baris.
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')  // <li> menjadi butir "- "
    .replace(/<[^>]*>/g, ' ')  // buang tag yang tersisa
  // Dekode entitas lalu rapikan per baris.
  return decodeHtmlEntities(withBreaks)
    .split('\n')  // pecah per baris
    // `[ \t ]+`: spasi, tab, dan NBSP (spasi tak terputus, karakter U+00A0
    // yang tertulis langsung di kode) dirapatkan jadi satu spasi.
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)  // buang baris kosong
    .join('\n')  // gabung kembali dengan baris baru
    .slice(0, maxChars)  // potong sampai batas karakter
}

/**
 * Mengambil nilai atribut HTML dari satu tag, mis. attr('<meta name="x" content="y">', 'content') = 'y'.
 *
 * Regex dibangun dinamis dari `name` (tidak di-escape, aman karena hanya
 * dipanggil dengan nama tetap di file ini). Bentuk yang dikenali: nilai
 * berkutip dua, berkutip satu, atau tanpa kutip. Hasil null bila atribut tidak ada.
 * Catatan: `\b` (batas kata) di depan nama juga cocok dengan `data-content=`
 * karena tanda minus dianggap batas kata; kasus tepi ini tidak ditangani di kode.
 */
function attr(tag: string, name: string): string | null {
  // Tiga grup tangkapan: m[1] nilai dalam "...", m[2] nilai dalam '...', m[3]
  // nilai tanpa kutip (sampai spasi atau '>'). `\\b` ditulis dengan dua garis
  // miring karena berada di dalam template literal string JavaScript.
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  // Atribut tidak ada: null.
  if (!m) return null
  // Nilai dari kutip ganda, kutip tunggal, atau tanpa kutip.
  return m[1] ?? m[2] ?? m[3] ?? null
}

/**
 * Mencari isi atribut `content` dari tag `<meta>` yang `property` atau `name`-nya
 * sama dengan `key` (huruf kecil), mis. 'og:title' atau 'description'.
 *
 * Mengembalikan isi tag meta PERTAMA yang cocok, atau null. Loop `while
 * ((m = re.exec(html)))` adalah idiom: regex global menyimpan posisi terakhir
 * (`lastIndex`), jadi tiap `exec` menemukan kecocokan berikutnya sampai habis (null).
 */
function metaContent(html: string, key: string): string | null {
  // Pola tag meta (semua kemunculan).
  const re = /<meta\b[^>]*>/gi
  // Hasil pencocokan.
  let m: RegExpExecArray | null
  // Telusuri tiap tag meta.
  while ((m = re.exec(html))) {
    // Teks tag.
    const tag = m[0]
    // Kunci: atribut property (OpenGraph) atau name.
    const k = attr(tag, 'property') ?? attr(tag, 'name')
    // Kunci cocok (huruf besar-kecil tidak dibedakan):
    if (k && k.toLowerCase() === key) {
      // ambil atribut content.
      const c = attr(tag, 'content')
      // Ada: kembalikan.
      if (c !== null) return c
    }
  }
  // Tidak ada tag yang cocok: null.
  return null
}

/**
 * Mengambil semua blok `<script type="application/ld+json">` dari HTML dan
 * mengubah isinya dari teks JSON menjadi objek (`JSON.parse`).
 * Blok yang JSON-nya rusak dilewati diam-diam (try/catch). Mengembalikan
 * array (mungkin kosong).
 */
function jsonLdBlocks(html: string): unknown[] {
  // Daftar isi blok JSON-LD.
  const out: unknown[] = []
  // Regex: tag script dengan atribut type berisi application/ld+json (kutip
  // opsional), lalu tangkap isinya (`([\s\S]*?)` grup 1, selazy mungkin) sampai
  // `</script>`. Tanda `+` pada ld+json di-escape (`\+`) karena `+` spesial di regex.
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi
  // Hasil pencocokan.
  let m: RegExpExecArray | null
  // Telusuri tiap blok script JSON-LD.
  while ((m = re.exec(html))) {
    // Isi blok tanpa spasi pinggir.
    const body = m[1].trim()
    // Kosong: lewati.
    if (!body) continue
    // try: urai JSON.
    try {
      // Simpan hasil.
      out.push(JSON.parse(body))
    } catch {  // JSON rusak
      /* blok rusak diabaikan */
    }
  }
  // Kembalikan semua blok.
  return out
}

/**
 * Mencari objek bertipe JobPosting secara rekursif di dalam data JSON-LD,
 * lalu menambahkannya ke array `out` (efek samping: `out` diubah, fungsi
 * tidak mengembalikan apa-apa).
 *
 * Aturan: kedalaman maksimal 4 (mencegah rekursi tak berujung); array ditelusuri
 * satu per satu; objek diperiksa `@type` (bisa string atau array string); bila
 * ada `@graph` (kumpulan node JSON-LD), ditelusuri juga. Bagian lain objek tidak
 * ditelusuri.
 */
function collectJobPostings(node: unknown, out: Record<string, unknown>[], depth = 0): void {
  // Kosong atau terlalu dalam (lebih dari 4 tingkat): berhenti.
  if (!node || depth > 4) return
  // Larik: telusuri tiap elemen.
  if (Array.isArray(node)) {
    // Telusuri elemen.
    for (const n of node) collectJobPostings(n, out, depth + 1)
    // Selesai.
    return
  }
  // Bukan objek: berhenti.
  if (typeof node !== 'object') return
  // Perlakukan sebagai objek.
  const obj = node as Record<string, unknown>
  // Tipe skema (@type).
  const type = obj['@type']
  // Tipe bisa teks atau larik.
  const types = Array.isArray(type) ? type : [type]
  // Bertipe JobPosting: kumpulkan.
  if (types.some((t) => t === 'JobPosting')) out.push(obj)
  // Telusuri @graph (kumpulan simpul).
  if (obj['@graph']) collectJobPostings(obj['@graph'], out, depth + 1)
}

/** Mengembalikan nilai bila string (sudah di-trim), selain itu '' (menghindari galat saat data JSON tak terduga). */
function asString(v: unknown): string {
  // Teks dipangkas; bukan teks: kosong.
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * Mengambil nama perusahaan dari field `hiringOrganization` JSON-LD yang
 * bisa berupa string, array (ambil elemen pertama), atau objek dengan field `name`.
 */
function organizationName(org: unknown): string {
  // Teks: nama itu sendiri.
  if (typeof org === 'string') return tidy(org)
  // Larik: ambil elemen pertama.
  if (Array.isArray(org)) return organizationName(org[0])
  // Objek: ambil properti name.
  if (org && typeof org === 'object') return tidy(asString((org as Record<string, unknown>).name))
  // Selain itu kosong.
  return ''
}

/**
 * Mengubah field `jobLocation` JSON-LD menjadi teks lokasi.
 * - array: setiap elemen diubah lalu dihilangkan duplikatnya dengan Set, ambil
 *   maksimal 3, digabung "; ";
 * - string: dipakai langsung;
 * - objek: pakai `address` (string, atau objek: kota, wilayah, negara,
 *   digabung ", " tanpa bagian kembar tidak peka huruf besar), atau `name`.
 * Hasil '' bila tidak ada data.
 */
function placeToLocation(place: unknown): string {
  // Larik tempat: gabungkan nama.
  if (Array.isArray(place)) {
    // Ubah tiap tempat menjadi teks, buang yang kosong.
    const parts = place.map(placeToLocation).filter(Boolean)
    // Buang duplikat, ambil paling banyak 3, gabung dengan "; ".
    return [...new Set(parts)].slice(0, 3).join('; ')
  }
  // Teks: pakai apa adanya.
  if (typeof place === 'string') return tidy(place)
  // Bukan objek: kosong.
  if (!place || typeof place !== 'object') return ''
  // Perlakukan sebagai objek.
  const p = place as Record<string, unknown>
  // Alamat tempat.
  const addr = p.address
  // Alamat berupa teks: pakai itu.
  if (typeof addr === 'string') return tidy(addr)
  // Alamat berupa objek: susun dari bagian-bagiannya.
  if (addr && typeof addr === 'object') {
    // Perlakukan sebagai objek alamat.
    const a = addr as Record<string, unknown>
    // Negara bisa berupa objek ({ name: ... }) atau string.
    const country = a.addressCountry && typeof a.addressCountry === 'object' ? asString((a.addressCountry as Record<string, unknown>).name) : asString(a.addressCountry)
    // Kota, wilayah, dan negara dibersihkan; buang yang kosong.
    const parts = [asString(a.addressLocality), asString(a.addressRegion), country].map(tidy).filter(Boolean)
    // Buang bagian yang kembar (tidak peka huruf besar) dengan menyisakan
    // kemunculan pertama: elemen dipertahankan hanya bila indeks pertama yang
    // cocok sama dengan posisinya sendiri.
    const uniq = parts.filter((v, i) => parts.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
    // Gabung dengan koma.
    return uniq.join(', ')
  }
  // Tanpa alamat: pakai nama tempat.
  return tidy(asString(p.name))
}

/**
 * Menyusun teks lokasi dari satu JobPosting.
 * Bila `jobLocationType` = 'TELECOMMUTE' (nilai schema.org untuk kerja remote)
 * hasilnya "Remote (lokasi)" atau "Remote". Bila bukan remote, hasilnya lokasi
 * fisik atau null; persyaratan lokasi pelamar (applicantLocationRequirements)
 * hanya dipakai untuk lowongan remote.
 */
function locationFromPosting(p: Record<string, unknown>): string | null {
  // Lokasi fisik.
  const physical = placeToLocation(p.jobLocation)
  // Pekerjaan jarak jauh bila jobLocationType bernilai TELECOMMUTE.
  const remote = String(p.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE'
  // Syarat lokasi pelamar.
  const reqs = p.applicantLocationRequirements
  // Daftar syarat sebagai larik.
  const reqNames = (Array.isArray(reqs) ? reqs : reqs ? [reqs] : [])
    .map((r) => (r && typeof r === 'object' ? tidy(asString((r as Record<string, unknown>).name)) : ''))  // ambil nama tiap syarat
    .filter(Boolean)  // buang yang kosong
  // Jarak jauh:
  if (remote) {
    // Keterangan lokasi: fisik, atau syarat pelamar.
    const where = physical || reqNames.join(', ')
    // Hasil "Remote (lokasi)" atau "Remote".
    return where ? `Remote (${where})` : 'Remote'
  }
  // Bukan jarak jauh: lokasi fisik atau null.
  return physical || null
}

/**
 * (Penjelasan tambahan untuk splitTitleAndCompany.) Langkah kerja:
 * 1. Rapikan teks (tidy); bila kosong kembalikan judul '' dan perusahaan null.
 * 2. Buang akhiran generik halaman karier (mis. "| Careers", "- Jobs").
 * 3. Coba tiga pola pemisah berurutan: " @ ", " at ", dan pemisah ' - ', ' – ',
 *    ' — ', ' | '. Pola cocok bila kedua sisi minimal 2 karakter. Sisi kanan
 *    dipotong pada " | " berikutnya (mis. "Role - Company | Extra").
 * 4. Bila tidak ada pola tetapi teks berakhiran nama situs (og:site_name),
 *    nama situs dipakai sebagai perusahaan dan sisanya sebagai judul.
 * 5. Selain itu seluruh teks = judul, perusahaan = nama situs atau null.
 * Catatan: pola " at " tidak peka huruf besar dan akan memotong judul yang
 * kebetulan memuat kata "at" di antara spasi; ini keterbatasan heuristik.
 */
/**
 * Pecah judul halaman menjadi posisi dan perusahaan. Pola yang dikenal: "Role @ Company", "Role at Company",
 * "Role - Company", "Role | Company", dan "Role - Company | Career Page". Tanpa pola, seluruh teks dianggap posisi.
 */
export function splitTitleAndCompany(rawTitle: string, siteName?: string | null): { title: string; company: string | null } {
  // Bersihkan judul.
  let text = tidy(rawTitle)
  // Kosong: tidak ada judul dan perusahaan.
  if (!text) return { title: '', company: null }
  // Buang akhiran generik halaman karier ("| Career Page", "| Careers", "- Jobs").
  // Regex akhiran generik: `\s*` spasi opsional, `[|–—-]` salah satu pemisah
  // (pipa, en dash, em dash, minus), lalu salah satu kata (career page, career(s),
  // job(s), lowongan, karir, karier), `\s*$` sampai akhir teks. Flag i = abaikan kapital.
  text = text.replace(/\s*[|–—-]\s*(career page|careers?|jobs?|lowongan|karir|karier)\s*$/i, '').trim()
  // Nama situs dibersihkan.
  const site = tidy(siteName)
  // Tiga pola berurutan. `(.+?)` = grup 1 selazy mungkin (judul), `(.+)` = grup 2
  // (perusahaan). Urutan penting: pola " @ " dicoba paling dulu.
  const sepPatterns: RegExp[] = [/^(.+?)\s+@\s+(.+)$/, /^(.+?)\s+at\s+(.+)$/i, /^(.+?)\s+[–—|-]\s+(.+)$/]
  // Coba tiap pola pemisah berurutan.
  for (const re of sepPatterns) {
    // Cocokkan pola.
    const m = re.exec(text)
    // `m &&` menjaga m bukan null; panjang tiap sisi minimal 2 karakter supaya
    // pemisah yang kebetulan ada di tengah kata pendek tidak memecah judul.
    if (m && m[1].trim().length >= 2 && m[2].trim().length >= 2) {
      // "Role - Company | Extra": ambil bagian sebelum "|" berikutnya sebagai perusahaan.
      const company = m[2].split(/\s+\|\s+/)[0].trim()
      // Kembalikan judul dan perusahaan.
      return { title: m[1].trim(), company: company || null }
    }
  }
  // Cadangan: judul diakhiri nama situs (mis. "Backend Engineer Acme" dengan
  // site "Acme"). Syarat `text.length > site.length + 2` memastikan masih ada
  // sisa teks untuk judul.
  if (site && text.toLowerCase().endsWith(site.toLowerCase()) && text.length > site.length + 2) {
    // Buang nama situs dari ujung judul beserta pemisahnya.
    const head = text.slice(0, text.length - site.length).replace(/[\s|–—-]+$/, '').trim()
    // Ada sisa judul: judul itu, perusahaan = nama situs.
    if (head) return { title: head, company: site }
  }
  // Tidak ada pola yang cocok: seluruh teks sebagai judul, perusahaan dari nama situs (atau null).
  return { title: text, company: site || null }
}

/**
 * Membaca metadata lowongan dari HTML sebuah halaman.
 *
 * @param html Isi HTML halaman.
 * @returns JobPageMetadata, atau null bila HTML kosong / tidak ada judul yang bisa dipercaya.
 *
 * Langkah:
 * 1. Prioritas 1 (JSON-LD): cari semua JobPosting; ambil yang pertama berjudul;
 *    bangun title, company, location, description; source 'json-ld'.
 * 2. Prioritas 2 (OpenGraph/title): ambil og:title, og:site_name dan tag <title>.
 * 3. Pilih kandidat judul: bila <title> memuat pola pemisah (" @ ", " at ",
 *    " - ", " | "), pakai <title>; kalau tidak, pakai og:title (atau <title>).
 * 4. Pecah judul dan perusahaan lewat splitTitleAndCompany.
 * 5. Deskripsi dari og:description atau meta description. `location` selalu null di jalur ini.
 *
 * Efek samping: tidak ada (fungsi murni). Catatan: `source` berisi 'opengraph'
 * bila og:title ada, meskipun kandidat judul diambil dari tag <title>.
 */
/** Baca metadata lowongan dari HTML. Null bila tidak ada judul yang bisa dipercaya. */
export function extractJobPageMetadata(html: string): JobPageMetadata | null {
  // Bukan teks atau kosong: null.
  if (typeof html !== 'string' || !html.trim()) return null

  // Prioritas 1: JSON-LD JobPosting.
  const postings: Record<string, unknown>[] = []
  // Kumpulkan semua JobPosting dari semua blok JSON-LD.
  for (const block of jsonLdBlocks(html)) collectJobPostings(block, postings)
  // Pakai yang pertama berjudul.
  for (const p of postings) {
    // Judul.
    const title = tidy(asString(p.title))
    // Tanpa judul: lewati.
    if (!title) continue
    // Perusahaan dari hiringOrganization.
    const company = organizationName(p.hiringOrganization) || null
    // Deskripsi mentah (HTML).
    const rawDesc = asString(p.description)
    // Ubah ke teks polos.
    const description = rawDesc ? htmlToPlainText(rawDesc) : ''
    // Kembalikan hasil dengan sumber json-ld.
    return { title, company, location: locationFromPosting(p), description: description || null, source: 'json-ld' }
  }

  // Prioritas 2: OpenGraph dan <title>.
  const ogTitle = metaContent(html, 'og:title')
  // Nama situs dari OpenGraph.
  const siteName = metaContent(html, 'og:site_name')
  // `?.[1]`: bila regex tidak cocok (null) hasilnya undefined; `?? null` mengubahnya
  // menjadi null. Grup 1 adalah isi di antara <title> dan </title>.
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? null
  // Judul dari <title> atau OpenGraph.
  const rawTitle = tidy(titleTag) || tidy(ogTitle)
  // Judul "@ Company" dari <title> lebih informatif daripada og:title yang kadang hanya berisi posisi.
  // Regex `/\s@\s|\sat\s|\s[–—|-]\s/i`: apakah <title> memuat " @ ", " at " atau
  // pemisah ' – ', ' — ', ' | ', ' - '. Bila ya, <title> dianggap lebih
  // informatif; bila tidak, pakai og:title lebih dulu.
  const candidate = /\s@\s|\sat\s|\s[–—|-]\s/i.test(tidy(titleTag)) ? tidy(titleTag) : tidy(ogTitle) || tidy(titleTag)
  // Tidak ada judul sama sekali: null.
  if (!candidate && !rawTitle) return null
  // Pisahkan judul dan perusahaan.
  const split = splitTitleAndCompany(candidate || rawTitle, siteName)
  // Tanpa judul: null.
  if (!split.title) return null
  // Deskripsi dari og:description atau meta description.
  const ogDesc = metaContent(html, 'og:description') ?? metaContent(html, 'description')
  // Ubah ke teks polos.
  const description = ogDesc ? htmlToPlainText(ogDesc) : ''
  // Sumber: opengraph bila ada og:title; selain itu title.
  const source: PageMetadataSource = ogTitle ? 'opengraph' : 'title'
  // Kembalikan hasil (tanpa lokasi).
  return { title: split.title, company: split.company, location: null, description: description || null, source }
}

// ───────────────────────────────────────────────────────────── pengambilan aman

// Opsi pengambilan halaman; semuanya opsional dan terutama dipakai oleh tes
// (fetchImpl, dnsLookup) atau untuk menimpa batas bawaan.
export interface PageFetchOptions {
  fetchImpl?: typeof fetch  // fetch pengganti (tes)
  /** Hanya tes: pengganti DNS. Tanpa ini, fetch nyata selalu memeriksa DNS (anti rebinding). */
  dnsLookup?: DnsLookupFn
  timeoutMs?: number  // batas waktu seluruh rantai
  maxBytes?: number  // batas ukuran isi
  maxRedirects?: number  // jumlah redirect maksimal
}

/**
 * Pemeriksaan akhir bentuk URL sebelum dibuka server (bagian dari pertahanan SSRF).
 * Lolos hanya bila: URL bisa di-parse; protokol https; tanpa user/password;
 * port kosong (default 443) atau tepat 443; dan isPublicHttpUrl(u.href) true.
 */
/** True bila URL aman untuk dibuka server: https saja, tanpa userinfo, tanpa port khusus, host publik. */
export function isSafePageFetchUrl(raw: string): boolean {
  // Urai URL.
  let u: URL
  // try: URL rusak ditolak.
  try {
    u = new URL(raw)
  } catch {  // URL rusak
    // Tolak.
    return false
  }
  // Hanya https.
  if (u.protocol !== 'https:') return false
  // Tanpa nama pengguna atau kata sandi di URL.
  if (u.username || u.password) return false
  // Hanya port 443 (bawaan https).
  if (u.port && u.port !== '443') return false
  // Pemeriksaan URL publik (bukan alamat lokal atau privat).
  return isPublicHttpUrl(u.href)
}

/**
 * Membaca isi respons sebagai teks dengan batas ukuran ketat.
 *
 * @param res      Objek Response dari fetch.
 * @param maxBytes Batas byte.
 * @returns Teks UTF-8, atau null bila melampaui batas.
 *
 * Langkah: (1) bila header Content-Length menyatakan ukuran > batas, batalkan
 * unduhan (`body.cancel()`) dan kembalikan null; (2) bila tidak ada `body`
 * stream, baca `res.text()` lalu cek ukuran; (3) bila ada, baca potongan demi
 * potongan lewat reader, jumlahkan ukuran, dan batalkan begitu melebihi batas;
 * (4) gabungkan potongan lalu decode. Header Content-Length bisa dipalsukan,
 * karena itu hitungan ukuran saat membaca stream tetap ada.
 * Catatan: decode selalu UTF-8 (charset di header Content-Type tidak dibaca).
 */
async function readLimitedText(res: Response, maxBytes: number): Promise<string | null> {
  // Ukuran yang diumumkan server (header content-length).
  const declared = Number(res.headers.get('content-length'))
  // Terlalu besar menurut header: batalkan unduhan.
  if (Number.isFinite(declared) && declared > maxBytes) {
    // `.catch(() => {})`: kegagalan membatalkan unduhan tidak penting, abaikan.
    await res.body?.cancel().catch(() => {})
    // Tolak.
    return null
  }
  // Tidak ada aliran: baca sekaligus.
  if (!res.body) {
    // Baca seluruh teks.
    const t = await res.text()
    // Terlalu besar: null.
    return Buffer.byteLength(t, 'utf8') > maxBytes ? null : t
  }
  // Pembaca aliran.
  const reader = res.body.getReader()
  // Potongan data.
  const chunks: Uint8Array[] = []
  // Total byte.
  let total = 0
  // `for (;;)` = loop tanpa batas sampai `break`/`return`. `reader.read()`
  // menghasilkan { done, value }; `done` true berarti aliran habis.
  for (;;) {
    // Baca satu potongan.
    const { done, value } = await reader.read()
    // Selesai.
    if (done) break
    // Tambah total.
    total += value.byteLength
    // Melebihi batas: batalkan dan tolak.
    if (total > maxBytes) {
      // Batalkan aliran.
      await reader.cancel().catch(() => {})
      // Tolak.
      return null
    }
    // Simpan potongan.
    chunks.push(value)
  }
  // Gabung dan decode sebagai UTF-8.
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks))
}

/**
 * Mengambil HTML sebuah halaman publik dengan semua pagar keamanan.
 *
 * @param rawUrl URL awal dari pengguna.
 * @param opts   Opsi (lihat PageFetchOptions).
 * @returns String HTML, atau null untuk kegagalan APA PUN (tidak pernah melempar).
 *
 * Langkah (dalam satu loop hop 0..maxRedirects):
 * 1. Cek bentuk URL (isSafePageFetchUrl).
 * 2. Cek DNS (verifyPublicUrlDns): semua IP harus publik. Dilewati hanya bila
 *    tes memakai fetch tiruan tanpa resolver tiruan.
 * 3. fetch dengan `redirect: 'manual'` dan sinyal timeout bersama untuk seluruh rantai.
 * 4. Status 3xx: baca header Location, selesaikan relatif terhadap URL
 *    sekarang, ulangi (validasi dari langkah 1 lagi). Tanpa Location: null.
 * 5. Status non-2xx: null. Content-Type ada tetapi bukan html/xml: null.
 * 6. Baca isi dengan batas ukuran (readLimitedText).
 * Bila redirect melebihi batas: null.
 *
 * Efek samping: panggilan jaringan keluar (dan lookup DNS).
 * Kalau diubah: menghapus pemeriksaan DNS atau `redirect: 'manual'` membuka
 * celah SSRF; menaikkan batas ukuran/waktu menambah beban server.
 */
/** Ambil HTML halaman publik dengan semua batas keamanan. Null pada kegagalan apa pun. */
export async function fetchPublicPageHtml(rawUrl: string, opts: PageFetchOptions = {}): Promise<string | null> {
  // Fungsi fetch (suntikan atau bawaan).
  const fetchImpl = opts.fetchImpl ?? fetch
  // Batas waktu.
  const timeoutMs = opts.timeoutMs ?? PAGE_FETCH_TIMEOUT_MS
  // Batas ukuran.
  const maxBytes = opts.maxBytes ?? PAGE_FETCH_MAX_BYTES
  // Batas redirect.
  const maxRedirects = opts.maxRedirects ?? PAGE_FETCH_MAX_REDIRECTS
  // Satu AbortSignal untuk semua hop: batas 5 detik berlaku untuk seluruh rantai,
  // bukan per permintaan.
  const signal = AbortSignal.timeout(timeoutMs)
  // try: galat apa pun menjadi null.
  try {
    // URL awal.
    let url = new URL(rawUrl)
    // `hop <= maxRedirects`: percobaan pertama + sejumlah redirect.
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Setiap hop wajib aman (https, publik, dan seterusnya).
      if (!isSafePageFetchUrl(url.href)) return null
      // DNS dicek sebelum setiap hop pada fetch nyata, atau bila resolver disuntikkan (tes).
      // Cek DNS dijalankan pada fetch asli (`fetchImpl === fetch`) atau bila resolver
      // disuntikkan. Waktu tunggu DNS paling lama 4 detik atau sisa batas total.
      if (opts.dnsLookup || fetchImpl === fetch) {
        // Periksa DNS (alamat tidak boleh privat).
        const dns = await verifyPublicUrlDns(url.href, { lookup: opts.dnsLookup, timeoutMs: Math.min(timeoutMs, 4_000) })
        // DNS tidak lolos: null.
        if (!dns.ok) return null
      }
      // Ambil halaman.
      const res = await fetchImpl(url.href, {
        // 'manual' = jangan ikuti redirect otomatis; tangani sendiri di bawah.
        redirect: 'manual',
        signal,  // sinyal batas waktu bersama
        headers: {  // header permintaan
          'User-Agent': USER_AGENT,  // nama pengunjung
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',  // jenis isi yang diterima
          'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',  // bahasa yang disukai
        },
      })
      // Redirect (3xx):
      if (res.status >= 300 && res.status < 400) {
        // alamat tujuan.
        const loc = res.headers.get('location')
        // Batalkan isi jawaban.
        await res.body?.cancel().catch(() => {})
        // Tanpa tujuan: null.
        if (!loc) return null
        // `new URL(loc, url)`: Location bisa relatif ("/jobs/1"); parameter kedua
        // menjadi dasar penyelesaian. `continue` = ulangi loop untuk hop berikutnya.
        url = new URL(loc, url)
        // Ikuti ke hop berikutnya.
        continue
      }
      // Status bukan sukses: tolak.
      if (!res.ok) {
        // Batalkan isi jawaban.
        await res.body?.cancel().catch(() => {})
        // Tolak.
        return null
      }
      // Jenis isi.
      const type = (res.headers.get('content-type') ?? '').toLowerCase()
      // Tipe isi harus mengandung 'html' atau 'xml' (mis. text/html, application/xhtml+xml).
      // Bila header Content-Type tidak ada, tetap diterima.
      if (type && !type.includes('html') && !type.includes('xml')) {
        // Batalkan isi jawaban.
        await res.body?.cancel().catch(() => {})
        // Tolak (bukan HTML).
        return null
      }
      // Baca isi dengan batas ukuran.
      return await readLimitedText(res, maxBytes)
    }
    // Terlalu banyak redirect: null.
    return null
  } catch {  // galat jaringan, timeout, atau URL rusak
    // Kembalikan null.
    return null
  }
}

/**
 * Pembungkus: ambil halaman lalu baca metadatanya. Mengembalikan null bila
 * halaman gagal diambil atau tidak ada judul; tidak pernah melempar (try/catch
 * sebagai jaring pengaman tambahan).
 */
/** Ambil halaman lowongan lalu baca metadatanya. Tidak pernah melempar. */
export async function fetchJobPageMetadata(rawUrl: string, opts: PageFetchOptions = {}): Promise<JobPageMetadata | null> {
  // try: galat apa pun menjadi null.
  try {
    // Ambil HTML halaman.
    const html = await fetchPublicPageHtml(rawUrl, opts)
    // Baca metadata bila HTML ada.
    return html ? extractJobPageMetadata(html) : null
  } catch {  // galat tak terduga
    // Kembalikan null.
    return null
  }
}

/**
 * Pabrik (factory) fungsi pembaca halaman: mengembalikan fungsi `(url) => ...`
 * yang sudah membawa `opts`. Inilah yang dipasang api/routes/jobs.ts ke parser
 * off-portal sebagai JobPageFetcher.
 */
export function createJobPageFetcher(opts: PageFetchOptions = {}): JobPageFetcher {
  // Pembaca halaman dengan opsi tetap.
  return (url) => fetchJobPageMetadata(url, opts)
}
