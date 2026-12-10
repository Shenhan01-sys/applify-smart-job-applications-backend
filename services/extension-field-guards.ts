/**
 * services/extension-field-guards.ts: dua "penjaga" jenis isian untuk rencana Ekstensi Browser: URL hanya boleh masuk kolom URL, dan kolom institusi hanya diisi dari tabel `education`.
 *
 * PERAN FILE
 * Latar belakangnya (komentar lama): pada uji kirim nyata SmartRecruiters (27 November 2026), kolom wajib "Institution*" pada blok Education ke-4 terisi URL LinkedIn. File ini menutup celah itu di semua jalur
 * (jawaban tersimpan, pencocokan fakta, AI) dengan fungsi murni: `isUrlValue` (apakah nilai satu URL?), `isUrlishControl` (apakah kolom menanyakan URL?), `isInstitutionControl` (apakah kolom nama institusi?),
 * dan `dropMisplacedUrlActions` (buang aksi yang menaruh URL di kolom yang bukan kolom URL, lalu jadikan kolomnya pertanyaan "Perlu dicek").
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (api/routes/extension.ts, POST /plan-form) dan services/saved-answer-fit.ts (menilai apakah jawaban tersimpan cocok dengan kolom).
 * - Mengimpor TIPE `SanitizedExtControl` dari extension-planner.ts (hanya tipe; tidak ada impor melingkar saat runtime).
 * - Tidak ada akses jaringan atau database.
 *
 * ANALOGI LARAVEL
 * Mirip kumpulan Rule validasi kustom (`Rule::url()` terbalik): bukan memvalidasi format, melainkan memastikan JENIS nilai cocok dengan JENIS kolom (URL tidak masuk kolom nama sekolah).
 *
 * DAFTAR ISI
 * - GuardControl, GuardAction: bentuk kontrol dan aksi minimal.
 * - normalize, ownText: normalisasi teks label.
 * - KNOWN_PROFILE_HOSTS, isUrlValue: pengenal nilai berupa URL.
 * - URLISH_RE, GENERIC_OWN_LABEL_RE, INSTITUTION_NOUN_RE, EDUCATION_ATTRIBUTE_RE, QUESTION_START_RE: regex pengenal label.
 * - isUrlishControl, isInstitutionControl, isHighSchoolInstitutionControl, dropMisplacedUrlActions: fungsi yang diekspor.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa label "Institution" tidak boleh menerima URL walau judul grupnya "LinkedIn"? Kolom berlabel institusi tidak pernah menerima URL; teks grup/atribut name tidak boleh membalikkan keputusan itu.
 * 2. Apa yang terjadi pada aksi yang dibuang? Id kolomnya dikembalikan sebagai `droppedControlIds` agar pemanggil menjadikannya pertanyaan "Perlu dicek" untuk pengguna.
 * 3. Apakah "Node.js" dianggap URL? Tidak: pola host profil membutuhkan nama situs dikenal (linkedin, github, dst.) diikuti TLD, dan URL tanpa skema lain tidak dihitung.
 */
// Hanya tipe (hilang saat kompilasi): bentuk satu kontrol formulir yang dibersihkan, dari extension-planner.ts.
import type { SanitizedExtControl } from './extension-planner.js'

/**
 * Penjaga jenis isian untuk rencana Ekstensi Browser Applify.
 *
 * Uji kirim nyata SmartRecruiters (27 November 2026): kolom wajib `Institution*` pada blok Education ke-4 terisi URL
 * LinkedIn. Dua aturan di sini menutup celahnya di semua jalur (jawaban tersimpan, pencocokan fakta, AI):
 *   1. Nilai yang berupa satu URL hanya boleh masuk kolom yang memang menanyakan URL, tautan, LinkedIn, GitHub,
 *      website, atau portofolio. Selain itu aksinya dibuang dan kolomnya menjadi pertanyaan "Perlu dicek".
 *   2. Kolom Institution, School, dan University hanya diisi dari tabel `education` (atau dibiarkan kosong).
 */

// GuardControl: bagian kontrol yang dipakai penjaga: `Pick<SanitizedExtControl, 'kind' | 'label' | ...>` ditambah `elementId` dan `inputMode` opsional.
type GuardControl = Pick<SanitizedExtControl, 'kind' | 'label' | 'groupLabel' | 'name' | 'placeholder' | 'inputType'> & {
  elementId?: string  // id elemen DOM (opsional)
  inputMode?: string  // mode input HTML (opsional)
}

// normalize: menormalkan teks label: NFKD (pisahkan huruf beraksen), buang tanda aksen (blok Unicode U+0300 sampai U+036F), huruf kecil, ganti pemisah `_ - . / [ ] : *` dengan spasi, rapatkan spasi, `trim`.
const normalize = (text: string): string =>
  String(text ?? '')  // ubah teks menjadi string (null aman)
    .normalize('NFKD')  // pisahkan huruf beraksen (NFKD)
    .replace(/[̀-ͯ]/g, '')  // buang tanda aksen
    .toLowerCase()  // huruf kecil
    .replace(/[_\-./[\]:*]+/g, ' ')  // pemisah menjadi spasi
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi di pinggir

// KNOWN_PROFILE_HOSTS: daftar nama situs profil dipisah `|` untuk disisipkan ke regex (linkedin, github, gitlab, bitbucket, behance, dribbble, twitter, facebook, instagram, medium, kaggle, stackoverflow).
/** Situs yang dikenal sebagai alamat profil, boleh tanpa skema ("github.com/budi"). */
const KNOWN_PROFILE_HOSTS = 'linkedin|github|gitlab|bitbucket|behance|dribbble|twitter|facebook|instagram|medium|kaggle|stackoverflow'

/**
 * isUrlValue: apakah `value` SELURUHNYA satu URL.
 *
 * Parameter: `value` (apa saja). Nilai kembali: boolean. Langkah: harus string; dipangkas; kosong atau mengandung spasi (`/\s/`) = false; lalu true bila (a) berskema `^https?:\/\/\S+$` atau (b) berawalan `www.` (`^www\.\S+\.\S+$`) atau
 * (c) alamat profil tanpa skema: regex dibangun dari daftar host: `^(?:[a-z0-9-]+\.)*(?:linkedin|github|...)\.(?:com|net|io|co|org|me|dev)(?:\/\S*)?$` = subdomain opsional, situs dikenal, TLD, jalur opsional. Flag `i`.
 * Backslash ganda `\\.` di dalam template literal menghasilkan `\.` pada regex. Teks panjang yang hanya memuat tautan di dalam kalimat (surat lamaran) bukan URL karena mengandung spasi.
 */
/**
 * Apakah `value` seluruhnya satu URL (tanpa spasi): berskema http(s), berawalan `www.`, atau alamat profil tanpa skema.
 * Teks panjang yang hanya memuat tautan di dalam kalimat (surat lamaran, esai) bukan URL. Nama seperti "Node.js" juga bukan.
 */
export function isUrlValue(value: unknown): boolean {
  if (typeof value !== 'string') return false  // bukan string: false
  const text = value.trim()  // buang spasi di pinggir
  if (!text || /\s/.test(text)) return false  // kosong atau mengandung spasi: bukan satu URL
  if (/^https?:\/\/\S+$/i.test(text) || /^www\.\S+\.\S+$/i.test(text)) return true  // diawali http(s):// atau www.: URL
  return new RegExp(`^(?:[a-z0-9-]+\\.)*(?:${KNOWN_PROFILE_HOSTS})\\.(?:com|net|io|co|org|me|dev)(?:\\/\\S*)?$`, 'i').test(text)  // nama situs profil dikenal tanpa skema, contoh "github.com/budi"
}

// URLISH_RE (di bawah penanda ini): kata penanda bahwa kolom MENANYAKAN URL: url/uri/link/tautan/website/web page/situs/laman/portfolio/portofolio/linkedin/github/gitlab/bitbucket/twitter/facebook/instagram/behance/dribbble/homepage/blog/social/sosmed/personal site/online profile/web profile/profile url.
// `urls?` = "url" atau "urls"; `web ?sites?` = spasi opsional; `\b` = batas kata. Sengaja sempit: label seperti Institution, Company, Description tidak pernah menerima URL.
// STATUS UAT-029: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-saved-answer-fit.test.ts) | E2E BELUM
/**
 * Kata yang menandai kolom meminta URL. Sengaja sempit: kolom berlabel lain (Institution, Company, Description)
 * tidak pernah menerima URL walau judul grup atau atribut `name`-nya menyebut LinkedIn.
 */
const URLISH_RE =
  /\b(?:urls?|uri|links?|tautan|website|web ?sites?|web ?pages?|situs|laman|portfolio|portofolio|linkedin|github|gitlab|bitbucket|twitter|facebook|instagram|behance|dribbble|homepage|home page|blog|social|sosmed|personal site|online profiles?|web profiles?|profile urls?)\b/  // pola kata penanda kolom menanyakan URL

// GENERIC_OWN_LABEL_RE: label polos seperti "Profile", "Account", "Username", "Other", "Additional", "Field", "Text" (seluruh teks, `^...$`). Label seperti ini maknanya ditentukan judul grupnya (mis. "Profile" di bawah grup "Links").
/** Label polos yang artinya ditentukan judul grupnya ("Profile" di bawah grup "Links"). Label bermakna lain tidak ikut grup. */
const GENERIC_OWN_LABEL_RE = /^(?:profile|profil|account|akun|username|user name|handle|other|lainnya|custom|additional|extra|input|field|text)$/

// INSTITUTION_NOUN_RE: kata benda institusi pendidikan: institution(s), institute(s), institusi, school(s), sekolah, sma, smk, universit(y/ies/as), college(s), kampus, perguruan tinggi, almamater/alma mater, academy, akademi, politeknik.
const INSTITUTION_NOUN_RE =
  /\b(?:institutions?|institutes?|institusi|schools?|sekolah|sma|smk|universit(?:y|ies|as)|colleges?|kampus|perguruan tinggi|almamater|alma mater|academy|akademi|politeknik)\b/  // pola kata benda institusi pendidikan

// EDUCATION_ATTRIBUTE_RE: kata yang menandakan label menanyakan ATRIBUT pendidikan (lokasi, tahun, nilai, jurusan, status, alamat, dll.), bukan nama institusi. `honou?rs` = ejaan honors/honours; `graduat\w*` = graduate/graduation.
/** Atribut lain dari pendidikan (lokasi, tahun, nilai, jurusan): label seperti ini bukan nama institusi. */
const EDUCATION_ATTRIBUTE_RE =
  /\b(?:locations?|lokasi|city|kota|country|negara|state|province|provinsi|year|years|tahun|date|tanggal|start|end|gpa|ipk|grade|nilai|degrees?|majors?|minor|field|jurusan|program|study|studi|level|type|jenis|status|graduat\w*|lulus|descriptions?|deskripsi|address|alamat|email|phone|telepon|contact|kontak|zip|postal|id|number|nomor|honou?rs|activities|thesis|skripsi|credits|sks|semester|duration|durasi|month|bulan|website|url|link)\b/  // pola atribut pendidikan (bukan nama institusi)

// QUESTION_START_RE: kalimat tanya yang diawali kata tanya (do, did, have, is, which, what, apakah, pernah, dimana, kapan, dst.): "Did you attend a university?" bukan kolom nama institusi.
/** Pertanyaan ("Did you attend a university?") dijawab model atau pengguna, bukan nama institusi. */
const QUESTION_START_RE = /^(?:do|did|does|have|has|are|is|will|would|can|could|should|which|what|when|where|how|why|apakah|pernah|pernahkah|dimana|di mana|kapan|mengapa)\b/

// ownText: teks label kolom itu sendiri (bukan judul grup): memakai yang pertama tidak kosong dari label, placeholder, name, elementId (`||` memilih yang pertama bernilai benar), lalu dinormalkan.
/** Teks label kolom itu sendiri (bukan judul grup): label, lalu placeholder, lalu atribut name atau id. */
function ownText(c: GuardControl): string {
  return normalize(c.label || c.placeholder || c.name || c.elementId || '')  // teks label kolom itu sendiri, dinormalkan
}

/**
 * isUrlishControl: apakah kolom menanyakan URL.
 *
 * Parameter: `c` (kontrol). Nilai kembali: boolean. Langkah (berhenti pada bukti pertama):
 * 1. `inputType` atau `inputMode` bernilai 'url': true.
 * 2. Label sendiri menyebut kata URL (URLISH_RE): true.
 * 3. Placeholder berawalan http:// atau www.: true.
 * 4. Label sendiri menyebut institusi: FALSE (tidak pernah kolom URL, apa pun atribut name atau judul grup-nya).
 * 5. Atribut name atau id menyebut kata URL: true.
 * 6. Label kosong atau polos ("Profile", "Other") DAN judul grup menyebut kata URL: true. Selain itu false.
 * Kalau diubah: menghapus langkah 4 membuat kolom "Institution" di bawah grup "LinkedIn" kembali menerima URL (bug aslinya).
 */
/**
 * Apakah kolom menanyakan URL: tipe input url, label (atau placeholder berawalan http) yang menyebut URL, tautan,
 * LinkedIn, GitHub, website, atau portofolio, atau atribut name/id yang menyebutnya. Label polos tanpa kata kunci
 * ("Profile", "Other") ikut judul grupnya. Kolom bernama institusi tidak pernah dianggap kolom URL oleh name, id, atau judul grupnya.
 */
export function isUrlishControl(c: GuardControl): boolean {
  if (String(c.inputType ?? '').toLowerCase() === 'url' || String(c.inputMode ?? '').toLowerCase() === 'url') return true  // tipe atau mode input url: pasti kolom URL
  const own = ownText(c)  // teks label kolom
  if (URLISH_RE.test(own)) return true  // label cocok pola URL
  if (/^(?:https?:\/\/|www\.)/i.test(String(c.placeholder ?? '').trim())) return true  // placeholder diawali http:// atau www.: kolom URL
  if (INSTITUTION_NOUN_RE.test(own)) return false  // label menyebut kata benda institusi: bukan kolom URL
  if (URLISH_RE.test(normalize(`${c.name} ${c.elementId ?? ''}`))) return true  // nama atau id elemen menyebut URL
  return (!own || GENERIC_OWN_LABEL_RE.test(own)) && URLISH_RE.test(normalize(c.groupLabel))  // label kosong atau generik: ikuti judul grup
}

/**
 * isInstitutionControl: apakah kolom adalah NAMA institusi pendidikan (Institution, School, University, College, "School name", "High school").
 *
 * Langkah: hanya kontrol `text` atau `select`; label yang mengandung tanda tanya = false; label kosong atau diawali kata tanya = false; true bila memuat kata benda institusi DAN tidak memuat kata atribut pendidikan ("School location", "Graduation year" = false).
 * Kolom institusi hanya diisi dari tabel `education` (atau dibiarkan kosong); tidak pernah dari AI atau jawaban tersimpan.
 */
/**
 * Kolom nama institusi pendidikan: Institution, School, University, College, "Name of school", "School name", "High school".
 * Bukan atribut lain (School location, Graduation year, Degree, Field of study) dan bukan pertanyaan ("Did you attend...?").
 * Hanya kolom teks atau pilihan.
 */
export function isInstitutionControl(c: GuardControl): boolean {
  if (c.kind !== 'text' && c.kind !== 'select') return false  // hanya kolom teks atau pilihan
  const raw = String(c.label || c.placeholder || c.name || c.elementId || '')  // teks label mentah (label, placeholder, nama, id)
  if (raw.includes('?')) return false  // mengandung tanda tanya: pertanyaan, bukan nama institusi
  const own = normalize(raw)  // label dinormalkan
  if (!own || QUESTION_START_RE.test(own)) return false  // kosong atau diawali kata tanya: bukan nama institusi
  return INSTITUTION_NOUN_RE.test(own) && !EDUCATION_ATTRIBUTE_RE.test(own)  // menyebut kata benda institusi dan bukan atribut pendidikan
}

// isHighSchoolInstitutionControl: kolom institusi yang secara khusus setingkat SMA (high school, senior high, secondary school, sma, smk, sekolah menengah). Dasarnya `isInstitutionControl` ditambah pola pada teks label.
/** Kolom nama institusi setingkat SMA ("High school", "SMA/SMK", "Secondary school"). */
export function isHighSchoolInstitutionControl(c: GuardControl): boolean {
  return isInstitutionControl(c) && /\b(?:high school|senior high|secondary school|sma|smk|sekolah menengah)\b/.test(ownText(c))  // kolom institusi yang menyebut SMA atau setara
}

// GuardAction: bentuk aksi isian minimal yang diperiksa: `controlId` dan `value` (apa saja).
/** Aksi isian minimal yang diperiksa penjaga URL. */
interface GuardAction {
  controlId: string  // id kontrol
  value: unknown  // nilai isian
}

/**
 * dropMisplacedUrlActions: membuang aksi isian yang menaruh URL di kolom yang bukan kolom URL.
 *
 * Generik `<A extends GuardAction>`: berlaku untuk tipe aksi apa pun yang minimal punya `controlId` dan `value`; hasil `actions` bertipe sama dengan masukan.
 * Parameter: `actions` (daftar aksi), `controls` (daftar kontrol, tiap kontrol punya `controlId`). Nilai kembali: `{ actions, droppedControlIds }` (aksi yang lolos dan id kolom yang dibuang).
 * Langkah: bangun `Map` id -> kontrol; untuk tiap aksi, bila kontrolnya ketemu DAN nilainya satu URL DAN kolomnya bukan kolom URL: catat id dan lewati; selain itu simpan. Aksi dengan id yang tidak dikenal dibiarkan.
 * Kalau diubah: bila aksi dengan kontrol tak dikenal ikut dibuang, aksi sah bisa hilang karena data kontrol tidak lengkap.
 */
/**
 * Buang aksi teks yang bernilai satu URL padahal kolomnya tidak menanyakan URL. Mengembalikan aksi yang lolos dan id
 * kolom yang dibuang, supaya pemanggil menjadikannya pertanyaan "Perlu dicek". Aksi untuk id yang tidak dikenal dibiarkan.
 */
export function dropMisplacedUrlActions<A extends GuardAction>(
  actions: readonly A[],  // aksi isian dari rencana
  controls: readonly (GuardControl & { controlId: string })[]  // kontrol yang dilihat ekstensi (dengan id kontrol)
): { actions: A[]; droppedControlIds: string[] } {  // hasil: aksi yang dipertahankan dan id kontrol yang dibuang
  const byId = new Map(controls.map((c) => [c.controlId, c]))  // peta id kontrol ke kontrol
  const kept: A[] = []  // aksi yang dipertahankan
  const droppedControlIds: string[] = []  // id kontrol yang dibuang
  for (const action of actions) {  // periksa tiap aksi
    const control = byId.get(action.controlId)  // kontrol untuk aksi ini
    if (control && isUrlValue(action.value) && !isUrlishControl(control)) {  // nilai berupa URL, tetapi kolom bukan kolom URL
      droppedControlIds.push(action.controlId)  // catat id yang dibuang
      continue  // lewati aksi ini
    }
    kept.push(action)  // aman: pertahankan
  }
  return { actions: kept, droppedControlIds }  // kembalikan hasil
}
