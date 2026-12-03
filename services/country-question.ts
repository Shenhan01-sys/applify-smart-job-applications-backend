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
const COUNTRY_WORD_RE = /\b(?:country|negara)\b/
const CITY_WORD_RE = /\b(?:city|cities|town|kota|kabupaten|municipality|address|alamat)\b/
const NOT_RESIDENCE_COUNTRY_RE =
  /\b(?:country|negara)\s+(?:code|dial(?:ing)?|calling|phone|of\s+(?:birth|origin|citizenship|nationality|issue|issuance))\b|\bkode\s+negara\b|\b(?:dial(?:ing)?|calling|passport|paspor|nationality|kewarganegaraan|citizen(?:ship)?|born|birth|lahir|origin|asal|visa|permit|authori[sz](?:ed|ation)|eligible|applying\s+(?:to|for))\b/
/** Label kolom negara yang tidak persis label negara polos tetapi jelas menanyakan tempat tinggal. */
const COUNTRY_RESIDENCE_HINT_RE = /\b(?:resid\w*|liv(?:e|es|ing)|located|based|tinggal|domisili|currently|saat ini|sekarang|working from)\b/

const norm = (text: string): string =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export interface CountryQuestionInput {
  /** Label pertanyaan (judul kolom). */
  label: string
  /** Seluruh teks yang menanyakan kolom: label, helperText, judul grup, placeholder. */
  asked: string
  /** True bila labelnya kolom lokasi polos ("Location", "Lokasi", "Domisili"). */
  locationLabel: boolean
}

/** True bila kolom lokasi atau negara ini menanyakan negara tempat tinggal pelamar, bukan kota. */
export function asksForResidenceCountryText(input: CountryQuestionInput): boolean {
  const asked = norm(input.asked)
  if (!COUNTRY_WORD_RE.test(asked) || CITY_WORD_RE.test(asked) || NOT_RESIDENCE_COUNTRY_RE.test(asked)) return false
  if (input.locationLabel) return true
  const label = norm(input.label)
  return COUNTRY_WORD_RE.test(label) && COUNTRY_RESIDENCE_HINT_RE.test(label)
}

// STATUS UAT-052: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-04 oleh Claude (Ashby ElevenLabs GTM Enablement, Location terisi Indonesia, persetujuan 2c0f1d4e terkirim, bukti vault 51) | BEKU: jangan ubah
//
// UAT-052b (Ashby ElevenLabs, 3 Des 2026): kolom Location yang menanyakan negara (UAT-052) tetap diisi "Yogyakarta, Indonesia" karena
// langkah 1 perencana (jawaban tersimpan menang) berjalan sebelum pencocokan fakta, dan `user_form_answers` menyimpan kunci
// "location" = "Yogyakarta, Indonesia" sejak 29 November. Daftar saran portal hanya berisi negara, jadi hasilnya "No results".
// Aturan: pada kolom yang menanyakan negara tempat tinggal, negara dari Pengaturan Otomasi (atau lokasi Profil) menang atas jawaban
// tersimpan yang berupa kota atau "kota, negara". Jawaban tersimpan yang persis nama sebuah negara tetap boleh dipakai.

/**
 * True bila teks persis satu nama negara ("Indonesia", "Malaysia"), bukan kota, provinsi, "kota, negara", atau teks lain
 * ("Indonesia +62", "Remote"). Memakai daftar negara yang sama dengan `countryFromLocation`.
 */
export function isCountryNameOnly(text: unknown): boolean {
  if (typeof text !== 'string' || !text.trim()) return false
  return countryFromLocation(text) !== null && cityFromLocation(text) === null
}

/**
 * Negara dari Pengaturan Otomasi (atau lokasi Profil) menggantikan jawaban tersimpan `savedAnswer` pada kolom yang menanyakan negara
 * tempat tinggal. Mengembalikan negara itu, atau null bila jawaban tersimpan dipakai seperti biasa: negaranya kosong, atau jawaban
 * tersimpan sudah berupa nama negara saja.
 */
export function residenceCountryOverride(savedAnswer: string, country: unknown): string | null {
  const c = typeof country === 'string' ? country.trim() : ''
  if (!c) return null
  return isCountryNameOnly(savedAnswer) ? null : c
}
