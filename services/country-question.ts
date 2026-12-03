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
