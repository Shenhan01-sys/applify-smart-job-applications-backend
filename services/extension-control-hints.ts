/**
 * services/extension-control-hints.ts: petunjuk jenis kontrol formulir (pemilih kode telepon negara dan kontrol "unggah berkas" yang menyamar sebagai dropdown).
 *
 * PERAN FILE
 * Ekstensi mengirim daftar kontrol formulir ke backend. Dua jenis kontrol tidak boleh menjadi pertanyaan pilihan di kartu Persetujuan: (1) dropdown kode telepon negara ("IDN", "+62"),
 * yang selalu diisi Indonesia (+62) dan tidak pernah ditanyakan; (2) dropdown "File PDF"/"Unggah berkas", yang sebenarnya unggahan berkas. File ini berisi regex dan fungsi murni untuk mengenali keduanya.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (api/routes/extension.ts, POST /plan-form): `isCountryCodeSelect`, `indonesiaDialOption`, `showsIndonesiaCode`, `isFileLikeSelect`.
 * - Logika yang sama ada di ekstensi (`extension/src/lib/controlHints.ts`) karena ekstensi juga menyusun pertanyaan dari kolom yang kosong. Ubah keduanya bersama.
 * - Mengimpor TIPE `SanitizedExtControl` dari extension-planner.ts (hanya tipe, jadi tidak ada impor melingkar saat runtime).
 *
 * ANALOGI LARAVEL
 * Mirip kumpulan helper/Rule kecil yang mengklasifikasikan input form (seperti `Str::contains`/`preg_match`) agar form builder tahu mana yang boleh ditanyakan ke pengguna.
 *
 * DAFTAR ISI
 * - HintControl: bentuk kontrol minimal yang dibutuhkan.
 * - DIAL_OPTION_RE, COUNTRY_CODE_LABEL_RE, BARE_INDONESIA_CODE_RE, BARE_ANY_CODE_RE, INDONESIA_NAME_RE, COUNTRY_WITH_DIAL_RE, PLUS_62_RE: regex kode telepon.
 * - isCountryCodeSelect(c), indonesiaDialOption(options), showsIndonesiaCode(c): fungsi untuk kode telepon.
 * - FILE_LABEL_RE, FILE_OPTION_RE, isFileLikeSelect(c): fungsi untuk dropdown unggah berkas.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa kode telepon tidak ditanyakan ke pengguna? Aplikasi ini untuk pelamar Indonesia; kode negara selalu +62 sehingga ditanya hanya mengganggu.
 * 2. Bagaimana membedakan dropdown unggah dari dropdown jawaban biasa? Dropdown unggah berlabel file/berkas/PDF dan pilihannya kosong atau semuanya juga kata unggah; dropdown dengan pilihan nyata ("KTP", "Paspor") bukan unggahan.
 * 3. Kenapa ada logika yang sama di ekstensi? Ekstensi menyusun pertanyaan dari kolom yang tidak terisi, jadi butuh aturan sama; keduanya harus diubah bersama.
 */
// Hanya tipe (hilang saat kompilasi): bentuk satu kontrol formulir yang sudah dibersihkan, didefinisikan di extension-planner.ts.
import type { SanitizedExtControl } from './extension-planner.js'

/**
 * Petunjuk jenis kontrol yang tidak boleh menjadi pertanyaan pilihan di kartu Persetujuan:
 *
 *   - Pemilih kode negara telepon (label "IDN", "+62", "Kode negara"; pilihan memuat kode telepon). Selalu diisi
 *     Indonesia (+62) dan tidak pernah ditanyakan.
 *   - Kontrol unggah berkas yang tampil sebagai dropdown ("File PDF", "Unggah berkas"). Bukan pilihan: berkasnya
 *     dipasang dari profil atau diunggah pengguna sendiri, jadi dilaporkan sebagai pertanyaan jenis `file`.
 *
 * Logika yang sama ada di ekstensi (`extension/src/lib/controlHints.ts`), karena ekstensi juga menyusun pertanyaan
 * dari kolom yang tidak terisi. Ubah keduanya bersama.
 */

// HintControl: bentuk kontrol yang dibutuhkan fungsi di sini. `Pick<Tipe, 'a' | 'b'>` mengambil hanya properti tertentu dari `SanitizedExtControl`; `& { elementId?: string }` menambah properti opsional `elementId`.
type HintControl = Pick<SanitizedExtControl, 'kind' | 'label' | 'groupLabel' | 'name' | 'placeholder' | 'options' | 'currentValue'> & {
  elementId?: string  // id elemen DOM (opsional)
}

// `\+\s?\d{1,4}\b`: tanda plus (di-escape `\+`), satu spasi opsional (`\s?`), 1 sampai 4 digit (`\d{1,4}`), batas kata. Cocok dengan "+62", "+ 1", "+1242" di dalam teks pilihan.
const DIAL_OPTION_RE = /\+\s?\d{1,4}\b/
// Label yang menyebut kode negara telepon: "kode negara/telepon/telp/area/panggilan", "country code", "dial code"/"dialing code", "calling code", "phone code/prefix/country". `(?:...)` = grup tanpa penangkapan, `\s+` = spasi, flag `i` = tidak peduli huruf besar/kecil.
const COUNTRY_CODE_LABEL_RE =
  /\b(?:kode\s+(?:negara|telepon|telp|area|panggilan)|country\s+code|dial(?:ing)?\s+code|calling\s+code|phone\s+(?:code|prefix|country))\b/i  // pola label yang menyebut kode negara telepon
// BARE_INDONESIA_CODE_RE: seluruh label hanya "+62", "IDN", atau "INA" (boleh diikuti "(opsional)"). `^...$` = harus cocok dari awal sampai akhir. Dealls menampilkan kode negara terpilih sebagai label kolom.
/** Label yang hanya berisi kode: "+62", "IDN", "INA". Dealls menampilkan kode negara terpilih sebagai label kolomnya. */
const BARE_INDONESIA_CODE_RE = /^\s*(?:\+\s?62|IDN|INA)\s*(?:\(\s*opsional\s*\))?\s*$/i
// BARE_ANY_CODE_RE: seluruh label hanya kode: plus + 1-4 digit ("+65") atau 2-3 huruf ("SGP").
const BARE_ANY_CODE_RE = /^\s*(?:\+\s?\d{1,4}|[A-Za-z]{2,3})\s*$/
// Kata "indonesia" utuh (`\b` batas kata), tidak peduli huruf besar/kecil.
const INDONESIA_NAME_RE = /\bindonesia\b/i
// COUNTRY_WITH_DIAL_RE: nama negara diikuti kode telepon, contoh "Afghanistan +93", "Åland Islands +358", "Indonesia (+62)" (tampilan pilihan terpilih pemilih kode negara SmartRecruiters). Bagian-bagian: `^[\p{L}\p{M}]` huruf Unicode pertama (`\p{L}` huruf, `\p{M}` tanda aksen);
// `[\p{L}\p{M} .,'’()-]{1,39}?` 1 sampai 39 karakter huruf, spasi, titik, koma, apostrof, kurung, atau tanda hubung (malas); `\s*\(?\+\s?\d{1,4}\)?$` spasi, kurung buka opsional, plus, 1-4 digit, kurung tutup opsional, akhir teks. Flag `u` = mode Unicode (wajib untuk `\p{...}`).
// Tanpa angka pada bagian nama dan paling panjang 40 huruf, supaya label biasa tidak ikut tercocokkan.
/**
 * Nama negara diikuti kode telepon ("Afghanistan +93", "Åland Islands +358", "Indonesia (+62)"): tampilan pilihan terpilih
 * pemilih kode negara SmartRecruiters. Tanpa angka di nama dan paling panjang 40 huruf, supaya label biasa tidak ikut.
 */
const COUNTRY_WITH_DIAL_RE = /^[\p{L}\p{M}][\p{L}\p{M} .,'’()-]{1,39}?\s*\(?\+\s?\d{1,4}\)?$/u
// `\+\s?62(?!\d)`: "+62" yang TIDAK diikuti digit lain (lookahead negatif `(?!\d)`), sehingga "+621" tidak dihitung kode Indonesia.
const PLUS_62_RE = /\+\s?62(?!\d)/

// isCountryCodeSelect: apakah kontrol ini dropdown pemilih kode telepon negara.
//
// Parameter: `c` (kontrol). Nilai kembali: boolean. Fungsi murni.
// Langkah (berhenti di bukti pertama):
// 1. Bukan `select`: false.
// 2. Pilihan (minimal 3) yang SEBAGIAN BESAR (>= 60 persen) memuat kode telepon: true.
// 3. Label/grup/nama/placeholder/elementId menyebut "kode negara" dan sejenis: true.
// 4. Label atau nilai terpilih berupa kode Indonesia polos atau "Negara +kode": true.
// 5. Label berupa kode negara lain ("SGP", "+65"): true hanya bila pilihannya memang berisi kode telepon atau nama Indonesia (agar label tiga huruf biasa tidak keliru).
// Kalau diubah: bila ambang 0,6 diturunkan, dropdown biasa yang kebetulan memuat angka bisa dikira pemilih kode telepon dan tidak ditanyakan ke pengguna.
/** Pemilih kode negara telepon: pilihannya (paling sedikit tiga) sebagian besar memuat kode telepon, atau labelnya menyebut kode negara. */
export function isCountryCodeSelect(c: HintControl): boolean {
  if (c.kind !== 'select') return false  // bukan dropdown: false
  const options = Array.isArray(c.options) ? c.options : []  // daftar pilihan (kosong bila bukan larik)
  const dialOptions = options.filter((o) => DIAL_OPTION_RE.test(o)).length  // jumlah pilihan yang berbentuk kode telepon (+62 dan sejenisnya)
  if (options.length >= 3 && dialOptions / options.length >= 0.6) return true  // minimal 3 pilihan dan 60% berupa kode telepon: pemilih kode telepon
  // `[...].join(' ')` menggabungkan semua teks kontrol jadi satu string untuk dicocokkan sekali. `c.elementId ?? ''` memakai string kosong bila tidak ada.
  const own = [c.label, c.groupLabel, c.name, c.placeholder, c.elementId ?? ''].join(' ')
  if (COUNTRY_CODE_LABEL_RE.test(own)) return true  // label menyebut kode negara: ya
  // Teks yang tampak pengguna: label dan nilai saat ini; `String(v ?? '')` mencegah null, `trim`, dan `filter(Boolean)` membuang yang kosong.
  const shown = [c.label, c.currentValue].map((v) => String(v ?? '').trim()).filter(Boolean)
  if (shown.some((v) => BARE_INDONESIA_CODE_RE.test(v) || COUNTRY_WITH_DIAL_RE.test(v))) return true  // label atau nilai berupa kode Indonesia atau "negara + kode"
  // Label berupa kode negara lain ("SGP", "+65") hanya dihitung bila pilihannya memang daftar negara atau kode telepon.
  return (
    shown.some((v) => BARE_ANY_CODE_RE.test(v)) &&  // label hanya berupa kode negara lain
    options.some((o) => DIAL_OPTION_RE.test(o) || INDONESIA_NAME_RE.test(o))  // dan pilihannya berupa daftar kode telepon atau nama Indonesia
  )
}

// indonesiaDialOption: memilih opsi Indonesia dari daftar kode negara. Parameter: `options` (teks pilihan). Nilai kembali: teks pilihan atau `null`.
// Prioritas (operator `??` mengambil yang pertama tidak null): (1) opsi yang menyebut Indonesia DAN +62; (2) opsi dengan +62; (3) opsi berisi IDN atau INA; (4) opsi yang menyebut Indonesia; (5) null. Fungsi dalam `find` adalah pembantu pencari opsi pertama yang cocok regex.
/** Pilihan Indonesia (+62) dari daftar kode negara, atau null bila daftarnya kosong atau tidak memuat Indonesia. */
export function indonesiaDialOption(options: readonly string[]): string | null {
  const list = options.filter((o) => typeof o === 'string' && o.trim())  // buang pilihan kosong atau bukan teks
  const find = (re: RegExp) => list.find((o) => re.test(o)) ?? null  // pembantu: pilihan pertama yang cocok dengan pola
  return (  // prioritas pilihan Indonesia
    list.find((o) => INDONESIA_NAME_RE.test(o) && PLUS_62_RE.test(o)) ??  // (1) menyebut Indonesia dan +62
    find(PLUS_62_RE) ??  // (2) berisi +62
    find(/\b(?:IDN|INA)\b/) ??  // (3) berisi IDN atau INA
    find(INDONESIA_NAME_RE) ??  // (4) menyebut Indonesia
    null  // tidak ada: null
  )
}

// showsIndonesiaCode: true bila label atau nilai saat ini sudah menunjukkan Indonesia (+62); dipakai agar kolom yang sudah benar tidak diisi ulang. `Pick<HintControl, 'label' | 'currentValue'>` = hanya dua properti itu yang dibutuhkan.
/** Nilai terpilih sekarang sudah Indonesia (+62): label kolom atau nilainya menyebutnya. */
export function showsIndonesiaCode(c: Pick<HintControl, 'label' | 'currentValue'>): boolean {
  return [c.label, c.currentValue].some((v) => {  // periksa label dan nilai saat ini
    const text = String(v ?? '').trim()  // teks bersih
    return BARE_INDONESIA_CODE_RE.test(text) || PLUS_62_RE.test(text) || INDONESIA_NAME_RE.test(text)  // kode Indonesia polos, +62, atau kata Indonesia
  })
}

// Kata penanda unggah berkas pada label: file, berkas, pdf, doc/docx (`docx?`), unggah, upload, lampiran, lampirkan, attach/attachment.
const FILE_LABEL_RE = /\b(?:file|berkas|pdf|docx?|unggah|upload|lampiran|lampirkan|attach(?:ment)?)\b/i
// Seperti di atas, ditambah kata yang lazim pada opsi dropdown unggah: browse, choose, pilih.
const FILE_OPTION_RE = /\b(?:file|berkas|pdf|docx?|unggah|upload|lampiran|lampirkan|attach(?:ment)?|browse|choose|pilih)\b/i

// isFileLikeSelect: apakah dropdown ini sebenarnya kontrol unggah berkas.
//
// Langkah: bukan `select` = false. Bila TIDAK ada pilihan: true bila label menyebut file/berkas. Bila ada pilihan: true hanya bila SEMUA pilihan memuat kata unggah (`every`) DAN (label menyebut file ATAU semua pilihan juga bernada file).
// Dropdown berisi jawaban nyata (mis. "Dokumen identitas": KTP, Paspor) tidak lolos karena pilihannya bukan kata unggah. Kalau diubah: bila `every` diganti `some`, dropdown jawaban yang memuat satu kata "pilih" ikut salah dikira unggahan.
/**
 * Kontrol pilihan yang sebenarnya unggah berkas: labelnya menyebut file/berkas/PDF/unggah, dan pilihannya kosong
 * atau seluruhnya juga kata unggah ("File PDF"). Dropdown yang pilihannya jawaban nyata (mis. "Dokumen identitas"
 * dengan KTP atau Paspor) bukan unggahan.
 */
export function isFileLikeSelect(c: HintControl): boolean {
  if (c.kind !== 'select') return false  // bukan dropdown: false
  const own = [c.label, c.groupLabel, c.name, c.placeholder, c.elementId ?? ''].join(' ')  // teks identitas kolom (label, grup, nama, placeholder, id)
  const options = Array.isArray(c.options) ? c.options : []  // daftar pilihan
  if (options.length === 0) return FILE_LABEL_RE.test(own)  // tanpa pilihan: andalkan label
  return options.every((o) => FILE_OPTION_RE.test(o)) && (FILE_LABEL_RE.test(own) || options.every((o) => FILE_LABEL_RE.test(o)))  // semua pilihan bernuansa unggah, dan (label atau semua pilihan) menyebut berkas
}
