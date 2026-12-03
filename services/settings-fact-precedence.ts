import { positiveSettingNumber } from './form-autofill.service.js'
import { isNoticePeriodQuestion, noticePeriodAnswer, noticePeriodDays } from './notice-period.js'
import { currenciesIn, sensitiveConcept } from './personal-fact-concepts.js'
import { salaryFieldCurrencies, savedSalaryCurrency, type SalaryFieldText } from './salary-currency.js'

// STATUS UAT-054: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
//
// Fakta yang bersumber dari Pengaturan Otomasi (`user_automation_settings`): ekspektasi gaji (`desired_salary`), gaji saat ini
// (`current_ctc`), dan masa pemberitahuan (`notice_period`). Nilai pengaturan SAAT INI menang atas jawaban tersimpan per pertanyaan
// (`user_form_answers`). UAT-054 (Dealls, PT Artra Intra Teknologi, 3 Des 2026): kartu persetujuan (dari pengaturan) menampilkan
// 10000000 dan "Immediately", tetapi formulir terisi 6000000 dan "Bisa segera" dari jawaban tersimpan lama. Jawaban tersimpan untuk
// konsep ini hanya dipakai bila nilai pengaturannya kosong (null, kosong, atau gaji 0).

export type SettingsFactConcept = 'expected_salary' | 'current_salary' | 'notice_period'

/** Bagian kontrol yang dibaca aturan ini. `SanitizedExtControl` di perencana memenuhinya. */
export interface SettingsFactControl extends SalaryFieldText {
  kind: string
  inputType: string
  options: string[]
  role?: string
  inputMode?: string
}

export interface SettingsFactOverride {
  concept: SettingsFactConcept
  /** Jawaban dari pengaturan untuk kontrol ini, atau null bila pengaturan menang tetapi tidak bisa menjawab kontrol ini (tanpa pilihan yang padan, di luar batas panjang). */
  value: string | null
}

/**
 * Konsep pengaturan dari label pertanyaan, atau null. Gaji tanpa penanda "saat ini" dihitung ekspektasi gaji, sama dengan kartu
 * persetujuan (`form-autofill.service.ts`): "Berapa tawaran gaji terendah yang akan Anda pertimbangkan?" menanyakan gaji minimum
 * yang diharapkan.
 */
export function settingsFactConcept(label: unknown): SettingsFactConcept | null {
  if (isNoticePeriodQuestion(label)) return 'notice_period'
  const concept = sensitiveConcept(label)
  if (concept === 'salary_current') return 'current_salary'
  if (concept === 'salary_expected' || concept === 'salary') return 'expected_salary'
  return null
}

/**
 * Jawaban masa pemberitahuan dari pengaturan untuk satu kontrol: kolom berangka (type=number, spinbutton, inputmode numeric) hanya
 * menerima angka, select dan radio memilih pilihan yang padan. Kosong bila belum diisi atau tanpa padanan. Satu aturan untuk jalur
 * fakta langsung dan jalur pengganti jawaban tersimpan di perencana.
 */
export function noticeAnswerForControl(control: SettingsFactControl, questionLabel: string, noticePeriod: unknown): string | null {
  const numericField = control.inputType === 'number' || control.role === 'spinbutton' || control.inputMode === 'numeric' || control.inputMode === 'decimal'
  const notice = noticePeriodAnswer(questionLabel.toLowerCase(), noticePeriod, {
    type: numericField ? 'number' : control.inputType,
    options: control.options,
    phraseWhenUnitless: true,
  })
  return notice.value || null
}

const onlySettingsCurrency = (found: ReadonlySet<string>, code: string): boolean => found.size === 0 || (found.size === 1 && found.has(code))

/**
 * Apakah nilai pengaturan harus menggantikan jawaban tersimpan `savedAnswer` pada kontrol ini, dan apa nilainya.
 *   - null: aturan ini tidak berlaku (bukan konsep pengaturan, pengaturan kosong, kotak centang, atau jawaban tersimpan dipertahankan
 *     seperti sebelumnya). Jawaban tersimpan dipakai seperti biasa.
 *   - `{ value }` berisi teks: pakai nilai itu, bukan jawaban tersimpan.
 *   - `{ value: null }`: pengaturan terisi dan menang, tetapi tidak bisa menjawab kontrol ini. Jawaban tersimpan lama TIDAK dipakai.
 * Masa pemberitahuan berlaku untuk semua jenis kontrol selain kotak centang. Gaji hanya untuk kolom teks (angka saja, "10000000");
 * select dan radio (rentang gaji, ya atau tidak) tetap memakai jawaban tersimpan. Kolom atau jawaban tersimpan yang menyebut mata
 * uang selain mata uang gaji tersimpan (rupiah) dibiarkan: itu pertanyaan lain, bukan fakta pengaturan ini.
 */
export function settingsFactOverride(
  control: SettingsFactControl,
  questionLabel: string,
  savedAnswer: string,
  settings: Record<string, any> | null | undefined
): SettingsFactOverride | null {
  if (!settings || control.kind === 'checkbox') return null
  const concept = settingsFactConcept(questionLabel)
  if (!concept) return null
  if (concept === 'notice_period') {
    if (noticePeriodDays(settings.notice_period) === null) return null
    return { concept, value: noticeAnswerForControl(control, questionLabel, settings.notice_period) }
  }
  const amount = positiveSettingNumber(concept === 'current_salary' ? settings.current_ctc : settings.desired_salary ?? settings.expected_salary)
  if (amount === null || control.kind !== 'text') return null
  const code = savedSalaryCurrency(settings).code
  if (!onlySettingsCurrency(salaryFieldCurrencies(control), code) || !onlySettingsCurrency(currenciesIn(savedAnswer), code)) return null
  return { concept, value: String(amount) }
}
