/**
 * services/country-question.ts: penentu apakah sebuah kolom formulir menanyakan NEGARA tempat tinggal (bukan kota).
 *
 * PERAN FILE
 * Beberapa formulir (mis. Ashby) menamai kolom lokasi hanya "Location", padahal pertanyaan sebenarnya "negara tempat tinggal"; daftar saran portal hanya berisi nama negara.
 * Bila Applify mengetik kota ("Yogyakarta"), portal menjawab "No results" dan kolom wajib tidak terisi. File ini berisi regex dan fungsi murni (tanpa jaringan/DB) untuk
 * mengenali pertanyaan bergaya negara itu, serta aturan bahwa negara dari Pengaturan Otomasi menang atas jawaban tersimpan berbentuk kota.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipakai services/extension-planner.ts (perencana pengisian formulir ekstensi; rute api/routes/extension.ts POST /plan-form) dan services/form-autofill.service.ts
 *   (pengisi formulir sisi server; rute api/routes/ai.ts) agar keduanya memakai aturan yang sama.
 * - Memanggil services/applicant-fallbacks.ts (`countryFromLocation`, `cityFromLocation`: pengenal nama negara dan kota dari teks lokasi).
 *
 * ANALOGI LARAVEL
 * Mirip kelas helper/rule validator kecil (seperti custom `Rule` class) berisi pola regex dan satu fungsi `passes()`.
 *
 * DAFTAR ISI
 * - COUNTRY_WORD_RE, CITY_WORD_RE, NOT_RESIDENCE_COUNTRY_RE, COUNTRY_RESIDENCE_HINT_RE: regex penanda.
 * - norm(text): menormalkan teks agar regex mudah mencocokkan.
 * - CountryQuestionInput, asksForResidenceCountryText(input): pengambil keputusan utama.
 * - isCountryNameOnly(text), residenceCountryOverride(savedAnswer, country): aturan "negara pengaturan menang atas jawaban kota".
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak sekadar mengecek kata "country"? Karena "Country code", "Country of birth", "citizenship", "visa/permit" juga memuat kata negara tetapi bukan negara tempat tinggal;
 *    `NOT_RESIDENCE_COUNTRY_RE` mengecualikannya.
 * 2. Bagaimana kalau kolom hanya berlabel "Location"? Bila `locationLabel` benar dan teks pertanyaan menyebut negara tanpa menyebut kota, dianggap menanyakan negara.
 * 3. Apa yang terjadi jika jawaban tersimpan sudah berupa nama negara saja ("Indonesia")? Jawaban itu tetap dipakai (`residenceCountryOverride` mengembalikan null).
 */
// `countryFromLocation(teks)` mengembalikan nama negara kanonik atau null; `cityFromLocation(teks)` mengembalikan nama kota atau null. Dipakai di `isCountryNameOnly`.
import { cityFromLocation, countryFromLocation } from './applicant-fallbacks.js'

// STATUS UAT-052: DIPERBAIKI 2026-12-03 | unit+integrasi LOLOS (tests/extension-planner-country-location-uat052.test.ts, tests/form-autofill-country-location-uat052.test.ts) | E2E BELUM
/**
 * Pertanyaan lokasi yang sebenarnya meminta NEGARA tempat tinggal, bukan kota. Dipakai bersama oleh perencana ekstensi
 * (`extension-planner.ts`) dan pengisi formulir server (`form-autofill.service.ts`) supaya keduanya tidak salah serupa.
 *
 * Ashby menamai kolom bertipe Location hanya "Location" dan menaruh pertanyaannya di deskripsi ("Country you're currently
 * residing in", `locationTypes: ["Country"]`). Daftar saran portal hanya berisi nama negara ("Indonesia"), jadi mengetik kota
 * ("Yogyakarta") menghasilkan "No results" dan kolom wajib itu tidak terisi (UAT-052, ElevenLabs 3 Desember 2026).
 *
 * Aturan: negara menang bila teks yang ditanyakan (label, helperText, judul grup, placeholder) menyebut negara, tidak menyebut
 * kota atau alamat, dan bukan negara kode telepon, kelahiran, asal, kewarganegaraan, atau izin kerja. Label polos "Location"
 * (atau label yang memuat kata negara dan kata tempat tinggal) cukup sebagai kolom lokasi.
 */
// `\b(?:country|negara)\b`: kata "country" atau "negara" utuh (`\b` = batas kata, `(?:...)` = grup tanpa penangkapan, `|` = atau). Tanpa flag `g` sehingga `.test` aman dipanggil berulang.
// Teks yang dites sudah dinormalkan huruf kecil oleh `norm`, jadi tidak perlu flag `i`.
const COUNTRY_WORD_RE = /\b(?:country|negara)\b/
// `\b(?:city|cities|town|kota|kabupaten|municipality|address|alamat)\b`: kata penanda bahwa yang ditanya kota/alamat. Bila ada, pertanyaan BUKAN pertanyaan negara.
const CITY_WORD_RE = /\b(?:city|cities|town|kota|kabupaten|municipality|address|alamat)\b/
// Pola "negara tetapi bukan negara tempat tinggal", tiga alternatif dipisah `|`:
// (1) `\b(?:country|negara)\s+(?:code|dial(?:ing)?|calling|phone|of\s+(?:birth|origin|citizenship|nationality|issue|issuance))\b`: "country code", "country dialing", "country calling", "country phone", "country of birth/origin/citizenship/nationality/issue/issuance"
//     (`dial(?:ing)?` = "dial" atau "dialing"; `\s+` = satu spasi atau lebih).
// (2) `\bkode\s+negara\b`: "kode negara" (bahasa Indonesia untuk kode negara telepon).
// (3) kata tunggal: dial/dialing/calling/passport/paspor/nationality/kewarganegaraan/citizen/citizenship/born/birth/lahir/origin/asal/visa/permit/authorized(ation)/eligible/"applying to|for"
//     (`authori[sz](?:ed|ation)` menerima ejaan authorised/authorized/authorisation/authorization).
const NOT_RESIDENCE_COUNTRY_RE =
  /\b(?:country|negara)\s+(?:code|dial(?:ing)?|calling|phone|of\s+(?:birth|origin|citizenship|nationality|issue|issuance))\b|\bkode\s+negara\b|\b(?:dial(?:ing)?|calling|passport|paspor|nationality|kewarganegaraan|citizen(?:ship)?|born|birth|lahir|origin|asal|visa|permit|authori[sz](?:ed|ation)|eligible|applying\s+(?:to|for))\b/  // pola: negara tetapi bukan tempat tinggal (kode negara, negara asal, kode telepon)
// COUNTRY_RESIDENCE_HINT_RE: kata petunjuk "tempat tinggal" pada label: resid* (resident, residing), live/lives/living, located, based, tinggal, domisili, currently, "saat ini", sekarang, "working from".
// `resid\w*` = "resid" diikuti huruf/angka berapa pun; `liv(?:e|es|ing)` = live/lives/living.
/** Label kolom negara yang tidak persis label negara polos tetapi jelas menanyakan tempat tinggal. */
const COUNTRY_RESIDENCE_HINT_RE = /\b(?:resid\w*|liv(?:e|es|ing)|located|based|tinggal|domisili|currently|saat ini|sekarang|working from)\b/

/**
 * norm: menormalkan teks sebelum dicocokkan regex.
 *
 * Langkah (berantai): `String(text ?? '')` (null jadi kosong) -> `normalize('NFKD')` (huruf beraksen dipecah menjadi huruf dasar + tanda aksen terpisah) ->
 * buang tanda aksen (blok Unicode "Combining Diacritical Marks", U+0300 sampai U+036F) -> huruf kecil -> `replace(/[^a-z ]+/g, ' ')` (apa pun selain huruf a-z dan spasi, termasuk angka dan tanda baca, jadi spasi) ->
 * `replace(/\s+/g, ' ')` (rapatkan spasi) -> `trim`. Catatan: huruf non-Latin ikut terbuang karena `[^a-z ]`.
 */
const norm = (text: string): string =>
  String(text ?? '')  // teks menjadi string
    .normalize('NFKD')  // pisahkan huruf beraksen
    .replace(/[̀-ͯ]/g, '')  // buang tanda aksen
    .toLowerCase()  // huruf kecil
    .replace(/[^a-z ]+/g, ' ')  // buang karakter selain huruf dan spasi
    .replace(/\s+/g, ' ')  // rapatkan spasi
    .trim()  // buang spasi tepi

// CountryQuestionInput: masukan fungsi keputusan: `label` (judul kolom), `asked` (seluruh teks yang menanyakan kolom: label + helperText + judul grup + placeholder), `locationLabel` (true bila label berupa kolom lokasi polos seperti "Location", "Lokasi", "Domisili").
export interface CountryQuestionInput {
  /** Label pertanyaan (judul kolom). */
  label: string
  /** Seluruh teks yang menanyakan kolom: label, helperText, judul grup, placeholder. */
  asked: string
  /** True bila labelnya kolom lokasi polos ("Location", "Lokasi", "Domisili"). */
  locationLabel: boolean
}

/**
 * asksForResidenceCountryText: true bila kolom ini menanyakan NEGARA tempat tinggal pelamar.
 *
 * Parameter: `input` (`CountryQuestionInput`). Nilai kembali: boolean. Fungsi murni.
 * Langkah kerja:
 * 1. Normalkan `asked`. Bila tidak menyebut negara, ATAU menyebut kota/alamat, ATAU cocok pola "bukan negara tempat tinggal": false.
 * 2. Bila `locationLabel` true: true (label polos "Location" sudah cukup).
 * 3. Selain itu, label (dinormalkan) harus memuat kata negara DAN petunjuk tempat tinggal ("country you currently reside in").
 * Kalau diubah: bila `NOT_RESIDENCE_COUNTRY_RE` dibuang, kolom "Country code" ikut diisi nama negara; bila syarat `CITY_WORD_RE` dibuang, kolom "City / Country" salah dianggap pertanyaan negara.
 */
/** True bila kolom lokasi atau negara ini menanyakan negara tempat tinggal pelamar, bukan kota. */
export function asksForResidenceCountryText(input: CountryQuestionInput): boolean {
  const asked = norm(input.asked)  // teks pertanyaan yang dinormalkan
  if (!COUNTRY_WORD_RE.test(asked) || CITY_WORD_RE.test(asked) || NOT_RESIDENCE_COUNTRY_RE.test(asked)) return false  // harus menyebut negara; bila menyebut kota atau alamat, atau negara yang bukan tempat tinggal (kode negara, negara asal): bukan
  if (input.locationLabel) return true  // label berupa lokasi polos: ya
  const label = norm(input.label)  // label dinormalkan
  return COUNTRY_WORD_RE.test(label) && COUNTRY_RESIDENCE_HINT_RE.test(label)  // label menyebut negara dan petunjuk tempat tinggal
}

// STATUS UAT-052: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (Ashby ElevenLabs GTM Enablement, Location terisi Indonesia, persetujuan 2c0f1d4e terkirim, bukti vault 51) | BEKU: jangan ubah
//
// UAT-052b (Ashby ElevenLabs, 3 Des 2026): kolom Location yang menanyakan negara (UAT-052) tetap diisi "Yogyakarta, Indonesia" karena
// langkah 1 perencana (jawaban tersimpan menang) berjalan sebelum pencocokan fakta, dan `user_form_answers` menyimpan kunci
// "location" = "Yogyakarta, Indonesia" sejak 29 November. Daftar saran portal hanya berisi negara, jadi hasilnya "No results".
// Aturan: pada kolom yang menanyakan negara tempat tinggal, negara dari Pengaturan Otomasi (atau lokasi Profil) menang atas jawaban
// tersimpan yang berupa kota atau "kota, negara". Jawaban tersimpan yang persis nama sebuah negara tetap boleh dipakai.

/**
 * isCountryNameOnly: true bila `text` PERSIS satu nama negara ("Indonesia"), bukan kota/provinsi/"kota, negara"/teks lain. Langkah: harus string tidak kosong; `countryFromLocation(text) !== null` (dikenali sebagai negara) DAN `cityFromLocation(text) === null` (tidak mengandung kota).
 */
/**
 * True bila teks persis satu nama negara ("Indonesia", "Malaysia"), bukan kota, provinsi, "kota, negara", atau teks lain
 * ("Indonesia +62", "Remote"). Memakai daftar negara yang sama dengan `countryFromLocation`.
 */
export function isCountryNameOnly(text: unknown): boolean {
  if (typeof text !== 'string' || !text.trim()) return false  // bukan teks atau kosong: false
  return countryFromLocation(text) !== null && cityFromLocation(text) === null  // dikenali sebagai nama negara tanpa kota
}

/**
 * residenceCountryOverride: menentukan apakah negara dari Pengaturan Otomasi (atau lokasi Profil) menggantikan jawaban tersimpan pada kolom yang menanyakan negara tempat tinggal.
 *
 * Parameter: `savedAnswer` (jawaban tersimpan), `country` (negara dari pengaturan; `unknown` karena asalnya bisa apa saja). Nilai kembali: negara pengganti, atau `null` bila jawaban tersimpan dipakai.
 * Langkah: pangkas `country` (bila string); kosong = null; jawaban tersimpan yang sudah berupa nama negara saja = null (boleh dipakai); selain itu kembalikan negara pengaturan.
 * Kalau diubah: bila baris `isCountryNameOnly` dihapus, jawaban tersimpan berupa negara pun selalu ditimpa pengaturan; bila pemeriksaan `!c` dihapus, string kosong bisa menimpa jawaban.
 */
/**
 * Negara dari Pengaturan Otomasi (atau lokasi Profil) menggantikan jawaban tersimpan `savedAnswer` pada kolom yang menanyakan negara
 * tempat tinggal. Mengembalikan negara itu, atau null bila jawaban tersimpan dipakai seperti biasa: negaranya kosong, atau jawaban
 * tersimpan sudah berupa nama negara saja.
 */
export function residenceCountryOverride(savedAnswer: string, country: unknown): string | null {
  const c = typeof country === 'string' ? country.trim() : ''  // negara dari pengaturan, spasi dibuang
  if (!c) return null  // kosong: tidak ada penggantian
  return isCountryNameOnly(savedAnswer) ? null : c  // jawaban tersimpan sudah berupa nama negara saja: biarkan (null); selain itu pakai negara dari pengaturan
}
