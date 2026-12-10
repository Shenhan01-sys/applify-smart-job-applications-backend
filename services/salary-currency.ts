/*
 * =====================================================================================================
 * services/salary-currency.ts  |  KESESUAIAN MATA UANG UNTUK TOKEN {{expected_salary}}
 * =====================================================================================================
 *
 * PERAN FILE
 *   Memutuskan apakah angka gaji harapan milik pengguna boleh otomatis diisikan ke sebuah kolom formulir
 *   lamaran. Masalahnya: pengaturan pengguna menyimpan gaji sebagai angka saja ("40000000"), padahal formulir
 *   perusahaan bisa meminta USD atau SGD. Salah mata uang berarti gaji salah puluhan kali lipat, jadi file ini
 *   hanya mengizinkan pengisian bila mata uangnya jelas cocok.
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/settings-fact-precedence.ts dan services/extension-planner.ts (perencana pengisian
 *   formulir untuk ekstensi Chrome, rute POST /api/extension/plan-form di api/routes/extension.ts).
 *   File ini memanggil currenciesIn() dari services/personal-fact-concepts.ts untuk mendeteksi mata uang dalam teks.
 *   Tes: tests/extension-planner-salary-currency.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip satu method Policy/Rule: input = pengaturan + teks kolom, output = boleh atau tidak.
 *
 * DAFTAR ISI
 *   SavedSalaryCurrency     tipe: mata uang gaji tersimpan { code, explicit }
 *   ISO_RE                  regex kode mata uang 3 huruf
 *   savedSalaryCurrency()   membaca mata uang gaji dari pengaturan (bawaan: idr, tersirat)
 *   SalaryFieldText         tipe: teks-teks kolom formulir tempat mata uang bisa disebut
 *   salaryFieldCurrencies() himpunan mata uang yang disebut kolom
 *   salaryTokenAllowedForField() keputusan akhir: boleh diisi atau tidak
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa tidak langsung isi gaji saja?
 *   J: "40000000" tanpa mata uang bisa dibaca USD/SGD oleh perekrut. Mengisi salah lebih buruk daripada bertanya.
 *   T: Kapan kolom bermata uang IDR diisi otomatis?
 *   J: Bila kolom menyebut tepat satu mata uang dan sama dengan mata uang gaji tersimpan (bawaan idr).
 *   T: Kapan kolom tanpa mata uang diisi?
 *   J: Hanya bila pengguna menulis mata uang secara eksplisit di datanya (explicit = true). Mata uang rupiah
 *      "tersirat" dari layar pengaturan tidak cukup untuk kolom yang tidak menyebut mata uang.
 */
// currenciesIn(teks) = mengembalikan himpunan kode mata uang (idr, usd, sgd, ...) yang disebut dalam teks (personal-fact-concepts.ts).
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

// Hasil pembacaan mata uang gaji. `explicit` membedakan "tertulis di data pengguna" (true) dari "tersirat dari layar
// pengaturan yang meminta angka rupiah" (false).
export interface SavedSalaryCurrency {
  /** Kode huruf kecil sesuai `personal-fact-concepts` ("idr", "usd"). */
  code: string  // kode mata uang huruf kecil
  /** true bila mata uang tertulis di data pengguna, false bila hanya tersirat dari layar pengaturan (rupiah). */
  explicit: boolean  // true bila mata uang tertulis di data pengguna
}

// Kode mata uang ISO 4217 = tepat tiga huruf (`^[A-Za-z]{3}$`), mis. IDR, USD, SGD. Anchor ^ dan $ mencegah kecocokan sebagian.
const ISO_RE = /^[A-Za-z]{3}$/

/**
 * Membaca mata uang gaji tersimpan dari baris pengaturan otomasi pengguna.
 *
 * Parameter: settings = baris user_automation_settings (boleh null). Nilai kembali: { code, explicit }.
 * Langkah: periksa kunci desired_salary_currency, expected_salary_currency, salary_currency berurutan; kunci pertama
 * yang berisi string 3 huruf dipakai (huruf kecil, explicit true). Bila tidak ada, bawaan { code: 'idr', explicit: false }.
 * Catatan: `settings?.[key]` = akses aman bila settings null/undefined (hasilnya undefined, bukan galat).
 * Kalau diubah: mengganti bawaan 'idr' mengubah asumsi untuk semua pengguna yang tidak menulis mata uangnya.
 */
export function savedSalaryCurrency(settings: Record<string, any> | null | undefined): SavedSalaryCurrency {
  // Coba tiga nama kolom pengaturan berurutan; yang pertama terisi menang.
  for (const key of ['desired_salary_currency', 'expected_salary_currency', 'salary_currency']) {
    // Nilai kolom ini (undefined bila tidak ada pengaturan).
    const raw = settings?.[key]
    // Hanya kode tiga huruf yang sah (misalnya IDR atau USD): kembalikan huruf kecil dan tandai tertulis jelas.
    if (typeof raw === 'string' && ISO_RE.test(raw.trim())) return { code: raw.trim().toLowerCase(), explicit: true }
  }
  // Tidak ada yang tertulis: anggap rupiah, tetapi bukan pilihan eksplisit pengguna (explicit false).
  return { code: 'idr', explicit: false }
}

// Semua properti opsional karena tiap formulir memberi petunjuk berbeda. `readonly string[]` =
// array yang tidak boleh diubah isinya.
/** Teks kolom tempat mata uang bisa disebut: label, placeholder, teks bantuan, judul grup/bagian, atribut, dan pilihan. */
export interface SalaryFieldText {
  label?: string  // label kolom
  placeholder?: string  // placeholder
  helperText?: string  // teks bantuan
  groupLabel?: string  // label grup
  groupHeading?: string  // judul grup
  sectionHeading?: string  // judul bagian
  name?: string  // atribut name kolom
  options?: readonly string[]  // pilihan kolom (select atau radio)
}

// Langkah: kumpulkan semua teks petunjuk kolom (label, placeholder, dst., ditambah semua pilihan di `options` lewat
// spread `...`), ubah tiap elemen jadi string (`String(t ?? '')` agar undefined jadi ''), gabung dengan spasi, lalu
// minta currenciesIn() mendeteksi mata uang yang disebut. Hasil: Set kode mata uang (bisa kosong).
export function salaryFieldCurrencies(field: SalaryFieldText): Set<string> {
  const text = [field.label, field.placeholder, field.helperText, field.groupLabel, field.groupHeading, field.sectionHeading, field.name, ...(field.options ?? [])]
    .map((t) => String(t ?? ''))  // ubah tiap elemen jadi teks (undefined menjadi teks kosong)
    .join(' ')  // gabung dengan spasi
  // Deteksi kode mata uang yang disebut di teks itu.
  return currenciesIn(text)
}

// Aturan keputusan:
//   - kolom tidak menyebut mata uang (found.size === 0): boleh hanya bila mata uang tersimpan eksplisit;
//   - kolom menyebut tepat satu mata uang dan sama dengan mata uang tersimpan: boleh;
//   - selain itu (menyebut beberapa mata uang, atau yang berbeda): tidak boleh, sehingga Applify bertanya ke pengguna.
// Kalau diubah: mengganti `found.size === 1` menjadi `>= 1` membuat kolom "IDR atau USD" ikut terisi dengan angka rupiah.
/** Apakah `{{expected_salary}}` boleh mengisi kolom ini. */
export function salaryTokenAllowedForField(field: SalaryFieldText, settings: Record<string, any> | null | undefined): boolean {
  // Ambil mata uang tersimpan.
  const saved = savedSalaryCurrency(settings)
  // Ambil mata uang yang disebut kolom.
  const found = salaryFieldCurrencies(field)
  // Kolom tidak menyebut mata uang: boleh hanya bila mata uang tersimpan eksplisit.
  if (found.size === 0) return saved.explicit
  // Kolom menyebut tepat satu mata uang dan sama dengan yang tersimpan: boleh.
  return found.size === 1 && found.has(saved.code)
}
