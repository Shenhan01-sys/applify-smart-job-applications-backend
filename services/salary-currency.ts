import { currenciesIn } from './personal-fact-concepts.js'

/**
 * Mata uang untuk token `{{expected_salary}}`. Kolom `user_automation_settings.desired_salary` hanya angka. Layar pengaturan
 * meminta "angka rupiah", jadi nilainya dibaca sebagai IDR, tetapi mata uang itu tersirat, bukan tersimpan. Aturan:
 *   - kolom menyebut mata uang (IDR, Rp, rupiah, USD, $, SGD, ...): hanya diisi bila persis satu mata uang dan sama dengan
 *     mata uang gaji tersimpan;
 *   - kolom tidak menyebut mata uang: diisi hanya bila gaji tersimpan punya mata uang yang tertulis eksplisit
 *     (kolom `desired_salary_currency` atau `salary_currency`, bila suatu saat ada). Selain itu ditanyakan, karena
 *     "40000000" di kolom tanpa mata uang bisa dibaca USD atau SGD oleh perekrut.
 */

export interface SavedSalaryCurrency {
  /** Kode huruf kecil sesuai `personal-fact-concepts` ("idr", "usd"). */
  code: string
  /** true bila mata uang tertulis di data pengguna, false bila hanya tersirat dari layar pengaturan (rupiah). */
  explicit: boolean
}

const ISO_RE = /^[A-Za-z]{3}$/

export function savedSalaryCurrency(settings: Record<string, any> | null | undefined): SavedSalaryCurrency {
  for (const key of ['desired_salary_currency', 'expected_salary_currency', 'salary_currency']) {
    const raw = settings?.[key]
    if (typeof raw === 'string' && ISO_RE.test(raw.trim())) return { code: raw.trim().toLowerCase(), explicit: true }
  }
  return { code: 'idr', explicit: false }
}

/** Teks kolom tempat mata uang bisa disebut: label, placeholder, teks bantuan, judul grup/bagian, atribut, dan pilihan. */
export interface SalaryFieldText {
  label?: string
  placeholder?: string
  helperText?: string
  groupLabel?: string
  groupHeading?: string
  sectionHeading?: string
  name?: string
  options?: readonly string[]
}

export function salaryFieldCurrencies(field: SalaryFieldText): Set<string> {
  const text = [field.label, field.placeholder, field.helperText, field.groupLabel, field.groupHeading, field.sectionHeading, field.name, ...(field.options ?? [])]
    .map((t) => String(t ?? ''))
    .join(' ')
  return currenciesIn(text)
}

/** Apakah `{{expected_salary}}` boleh mengisi kolom ini. */
export function salaryTokenAllowedForField(field: SalaryFieldText, settings: Record<string, any> | null | undefined): boolean {
  const saved = savedSalaryCurrency(settings)
  const found = salaryFieldCurrencies(field)
  if (found.size === 0) return saved.explicit
  return found.size === 1 && found.has(saved.code)
}
