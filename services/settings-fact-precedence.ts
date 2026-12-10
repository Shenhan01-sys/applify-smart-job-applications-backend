/*
 * =====================================================================================================
 * services/settings-fact-precedence.ts  |  PENGATURAN MENANG ATAS JAWABAN TERSIMPAN (gaji dan notice period)
 * =====================================================================================================
 *
 * PERAN FILE
 *   Ada dua sumber nilai untuk pertanyaan formulir: Pengaturan Otomasi pengguna (`user_automation_settings`: gaji
 *   harapan `desired_salary`, gaji saat ini `current_ctc`, masa pemberitahuan `notice_period`) dan jawaban tersimpan
 *   per pertanyaan (`user_form_answers`). File ini menetapkan aturannya: nilai Pengaturan TERBARU menang atas jawaban
 *   tersimpan yang mungkin sudah usang. Jawaban tersimpan hanya dipakai bila Pengaturan kosong.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-planner.ts (rute POST /api/extension/plan-form di api/routes/extension.ts) lewat
 *   settingsFactOverride(), dan oleh services/notice-saved-answer.ts (noticeAnswerForControl). File ini memanggil
 *   services/form-autofill.service.ts (positiveSettingNumber), notice-period.ts, personal-fact-concepts.ts,
 *   dan salary-currency.ts. Tes: tests/settings-fact-precedence-uat054.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip logika "setting menimpa nilai cache" di Service: urutan prioritas sumber data, tanpa akses database.
 *
 * DAFTAR ISI
 *   SettingsFactConcept, SettingsFactControl, SettingsFactOverride   tipe data
 *   settingsFactConcept()     label pertanyaan -> konsep (expected_salary, current_salary, notice_period) atau null
 *   noticeAnswerForControl()  jawaban masa pemberitahuan menurut bentuk kontrol
 *   onlySettingsCurrency()    mata uang kolom/jawaban sesuai mata uang pengaturan
 *   settingsFactOverride()    fungsi utama: pakai nilai Pengaturan menggantikan jawaban tersimpan atau tidak
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa Pengaturan lebih diutamakan daripada jawaban tersimpan?
 *   J: Kasus UAT-054: kartu persetujuan menampilkan nilai dari Pengaturan (10000000, "Immediately"), tetapi formulir
 *      terisi 6000000 dan "Bisa segera" dari jawaban tersimpan lama. Kedua tempat harus konsisten.
 *   T: Apa arti `{ value: null }` dari settingsFactOverride?
 *   J: Pengaturan terisi dan menang, tetapi tidak bisa menjawab kontrol ini (mis. tidak ada pilihan yang padan). Jawaban
 *      tersimpan lama TIDAK dipakai; kontrol dijadikan pertanyaan untuk pengguna.
 *   T: Mengapa gaji hanya untuk kolom teks?
 *   J: Select/radio (rentang gaji, ya/tidak) bentuknya berbeda dari satu angka; untuk itu jawaban tersimpan tetap dipakai.
 */
// positiveSettingNumber(nilai) = angka > 0 atau null (kosong, NaN, 0, dan negatif dianggap "belum diisi"). Dari form-autofill.service.ts.
import { positiveSettingNumber } from './form-autofill.service.js'
// notice-period.ts: isNoticePeriodQuestion = label menanyakan masa pemberitahuan; noticePeriodAnswer = jawaban sesuai tipe kolom;
// noticePeriodDays = kolom notice_period dibaca sebagai hari (null bila belum diisi, 0 sah berarti bisa langsung).
import { isNoticePeriodQuestion, noticePeriodAnswer, noticePeriodDays } from './notice-period.js'
// personal-fact-concepts.ts: currenciesIn = himpunan kode mata uang yang disebut dalam teks; sensitiveConcept = konsep fakta pribadi suatu label.
import { currenciesIn, sensitiveConcept } from './personal-fact-concepts.js'
// salary-currency.ts: salaryFieldCurrencies = mata uang yang disebut kolom; savedSalaryCurrency = mata uang gaji tersimpan;
// SalaryFieldText = tipe teks-teks kolom (dipakai sebagai induk SettingsFactControl).
import { salaryFieldCurrencies, savedSalaryCurrency, type SalaryFieldText } from './salary-currency.js'

// STATUS UAT-054: SELESAI | unit+integrasi LOLOS | E2E LOLOS 2026-12-03 oleh Claude (Dealls PT Artra Intra Teknologi, persetujuan cac42502 terkirim, bukti vault 51) | BEKU: jangan ubah
//
// Fakta yang bersumber dari Pengaturan Otomasi (`user_automation_settings`): ekspektasi gaji (`desired_salary`), gaji saat ini
// (`current_ctc`), dan masa pemberitahuan (`notice_period`). Nilai pengaturan SAAT INI menang atas jawaban tersimpan per pertanyaan
// (`user_form_answers`). UAT-054 (Dealls, PT Artra Intra Teknologi, 3 Des 2026): kartu persetujuan (dari pengaturan) menampilkan
// 10000000 dan "Immediately", tetapi formulir terisi 6000000 dan "Bisa segera" dari jawaban tersimpan lama. Jawaban tersimpan untuk
// konsep ini hanya dipakai bila nilai pengaturannya kosong (null, kosong, atau gaji 0).

// Tiga konsep fakta yang bersumber dari Pengaturan: ekspektasi gaji, gaji saat ini, dan masa pemberitahuan.
export type SettingsFactConcept = 'expected_salary' | 'current_salary' | 'notice_period'

/** Bagian kontrol yang dibaca aturan ini. `SanitizedExtControl` di perencana memenuhinya. */
// `extends SalaryFieldText` = mewarisi properti teks kolom (label, placeholder, dst.). Tambahan: kind (text/select/radio/checkbox...),
// inputType (type atribut input), options (pilihan), role (ARIA), inputMode (keyboard).
export interface SettingsFactControl extends SalaryFieldText {
  kind: string  // jenis kontrol (text, checkbox, dan lain-lain)
  inputType: string  // atribut type pada input
  options: string[]  // pilihan (select atau radio)
  role?: string  // role ARIA
  inputMode?: string  // inputMode (jenis keyboard)
}

// Hasil keputusan: concept = konsep yang menang; value = teks pengganti, atau null bila Pengaturan menang tetapi tidak bisa menjawab kontrol ini.
export interface SettingsFactOverride {
  concept: SettingsFactConcept  // konsep yang menang
  /** Jawaban dari pengaturan untuk kontrol ini, atau null bila pengaturan menang tetapi tidak bisa menjawab kontrol ini (tanpa pilihan yang padan, di luar batas panjang). */
  value: string | null
}

/**
 * Konsep pengaturan dari label pertanyaan, atau null. Gaji tanpa penanda "saat ini" dihitung ekspektasi gaji, sama dengan kartu
 * persetujuan (`form-autofill.service.ts`): "Berapa tawaran gaji terendah yang akan Anda pertimbangkan?" menanyakan gaji minimum
 * yang diharapkan.
 */
export function settingsFactConcept(label: unknown): SettingsFactConcept | null {
  // Label menanyakan masa pemberitahuan: konsep notice_period.
  if (isNoticePeriodQuestion(label)) return 'notice_period'
  // Pemetaan: salary_current -> current_salary; salary_expected atau salary (tanpa penanda "saat ini") -> expected_salary; selain itu null.
  // Gaji ambigu dihitung ekspektasi gaji agar sama dengan kartu persetujuan (form-autofill.service.ts).
  // Tentukan konsep sensitif dari label (gaji saat ini, gaji diharapkan, gaji umum, atau bukan).
  const concept = sensitiveConcept(label)
  // Gaji saat ini.
  if (concept === 'salary_current') return 'current_salary'
  // Gaji diharapkan, atau gaji tanpa penanda: dianggap gaji diharapkan.
  if (concept === 'salary_expected' || concept === 'salary') return 'expected_salary'
  // Bukan konsep pengaturan: null.
  return null
}

/**
 * Jawaban masa pemberitahuan dari pengaturan untuk satu kontrol: kolom berangka (type=number, spinbutton, inputmode numeric) hanya
 * menerima angka, select dan radio memilih pilihan yang padan. Kosong bila belum diisi atau tanpa padanan. Satu aturan untuk jalur
 * fakta langsung dan jalur pengganti jawaban tersimpan di perencana.
 */
export function noticeAnswerForControl(control: SettingsFactControl, questionLabel: string, noticePeriod: unknown): string | null {
  // Kolom hanya-angka: type=number, role spinbutton, atau inputMode numeric/decimal. Kolom seperti itu hanya menerima angka,
  // jadi jawaban berupa kata ("Immediately") ditolak portal. Opsi `phraseWhenUnitless: true` membuat kolom teks tanpa satuan di label
  // dijawab dengan satuan ("30 days"). `notice.value || null` mengubah teks kosong menjadi null.
  const numericField = control.inputType === 'number' || control.role === 'spinbutton' || control.inputMode === 'numeric' || control.inputMode === 'decimal'
  // Hitung jawaban masa pemberitahuan sesuai bentuk kontrol.
  const notice = noticePeriodAnswer(questionLabel.toLowerCase(), noticePeriod, {
    type: numericField ? 'number' : control.inputType,  // kolom angka memakai tipe number
    options: control.options,  // pilihan kontrol
    phraseWhenUnitless: true,  // tanpa satuan di label, jawaban memakai satuan ("30 days")
  })
  // Teks kosong menjadi null.
  return notice.value || null
}

// true bila himpunan mata uang kosong (tidak menyebut mata uang) atau hanya berisi mata uang pengaturan (`code`). Dipakai
// agar kolom/jawaban bermata uang lain (mis. USD) tidak ditimpa angka rupiah.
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
  control: SettingsFactControl,  // kontrol formulir
  questionLabel: string,  // label pertanyaan
  savedAnswer: string,  // jawaban tersimpan dari pengguna
  settings: Record<string, any> | null | undefined  // pengaturan otomasi pengguna
): SettingsFactOverride | null {
  // Langkah kerja:
  //   1. Tanpa pengaturan atau kontrol kotak centang -> null (aturan tidak berlaku).
  //   2. Tentukan konsep dari label; bukan konsep pengaturan -> null.
  //   3. notice_period: bila kolom di Pengaturan belum diisi (noticePeriodDays null) -> null (pakai jawaban tersimpan);
  //      bila diisi -> { concept, value: noticeAnswerForControl(...) } (value bisa null bila tak ada padanan).
  //   4. Gaji: ambil angka positif dari current_ctc (gaji saat ini) atau desired_salary lalu expected_salary (ekspektasi;
  //      `a ?? b` memakai b hanya bila a null/undefined). Tanpa angka, atau kontrol bukan kolom teks -> null.
  //   5. Cek mata uang: kolom dan jawaban tersimpan tidak boleh menyebut mata uang selain mata uang gaji tersimpan.
  //   6. Hasil: { concept, value: String(angka) }.
  // Kalau diubah: menghapus cek mata uang membuat angka rupiah masuk ke kolom bertanda USD.
  if (!settings || control.kind === 'checkbox') return null
  // Tentukan konsep dari label pertanyaan.
  const concept = settingsFactConcept(questionLabel)
  // Bukan konsep pengaturan: null.
  if (!concept) return null
  // Masa pemberitahuan.
  if (concept === 'notice_period') {
    // Kolom di Pengaturan belum diisi: null, pakai jawaban tersimpan.
    if (noticePeriodDays(settings.notice_period) === null) return null
    // Diisi: jawaban dihitung dari pengaturan (bisa null bila tak bisa menjawab kontrol ini).
    return { concept, value: noticeAnswerForControl(control, questionLabel, settings.notice_period) }
  }
  // Operator ternary `cond ? a : b ?? c` dibaca `cond ? a : (b ?? c)`: untuk gaji saat ini pakai current_ctc; untuk
  // ekspektasi pakai desired_salary, dan bila itu kosong pakai expected_salary (nama kolom lama/alternatif).
  const amount = positiveSettingNumber(concept === 'current_salary' ? settings.current_ctc : settings.desired_salary ?? settings.expected_salary)
  // Tanpa angka positif, atau kontrol bukan kolom teks: null.
  if (amount === null || control.kind !== 'text') return null
  // Kode mata uang pengaturan (bawaan idr).
  const code = savedSalaryCurrency(settings).code
  // Kolom atau jawaban tersimpan menyebut mata uang lain: null (jangan menimpa dengan rupiah).
  if (!onlySettingsCurrency(salaryFieldCurrencies(control), code) || !onlySettingsCurrency(currenciesIn(savedAnswer), code)) return null
  // Hasil: angka gaji sebagai teks.
  return { concept, value: String(amount) }
}
