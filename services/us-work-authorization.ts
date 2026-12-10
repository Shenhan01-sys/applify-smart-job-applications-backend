/*
 * =====================================================================================================
 * services/us-work-authorization.ts  |  ATURAN JAWABAN KEWARGANEGARAAN / IZIN KERJA AS
 * =====================================================================================================
 *
 * PERAN FILE
 *   Memutuskan apakah Applify boleh menjawab otomatis pertanyaan formulir seperti "Are you legally authorized to work
 *   in the US?" atau "Citizenship status" dari kolom `user_automation_settings.us_citizenship`. Aturannya sengaja
 *   ketat: hanya lowongan yang jelas berlokasi di Amerika Serikat, dan hanya bila isi kolom cocok PERSIS dengan daftar
 *   status yang sah. Selain itu jawaban dikosongkan sehingga pengguna ditanya (fakta pribadi tidak boleh ditebak).
 *
 * POSISI DI ALUR APPLIFY
 *   Dipanggil oleh services/extension-planner.ts (perencana pengisian formulir untuk ekstensi Chrome, rute
 *   POST /api/extension/plan-form di api/routes/extension.ts) dan services/form-autofill.service.ts (pengisi formulir
 *   sisi server, rute POST /api/ai/fill-form di api/routes/ai.ts dan jalur kartu persetujuan lewat
 *   services/approval-answers.service.ts). File ini memanggil countryFromLocation() dari services/applicant-fallbacks.ts.
 *   Tes: tests/us-work-authorization.test.ts.
 *
 * ANALOGI LARAVEL
 *   Mirip satu class Rule / Policy kecil: menerima data (kolom pengaturan + lokasi lowongan + pilihan formulir) dan
 *   mengembalikan jawaban atau "tidak ada jawaban aman". Tidak menyentuh database.
 *
 * DAFTAR ISI
 *   YES_LIKE, isYesLike()                    pengenal jawaban "ya" (Yes, Ya, Iya, ...)
 *   US_WORK_AUTHORIZED_VALUES                nilai persis yang berarti berhak bekerja di AS tanpa sponsor
 *   normalizeCitizenshipValue()              menormalkan teks status kewarganegaraan
 *   isUsJobLocation()                        apakah lokasi lowongan jelas di Amerika Serikat
 *   workAuthorizationFromUsCitizenship()     'Yes' atau '' untuk pertanyaan izin kerja
 *   CitizenshipFormAnswer, NO_ANSWER, MATCHED_CONFIDENCE   bentuk jawaban dan nilai keyakinan
 *   citizenshipFormAnswer()                  jawaban untuk pertanyaan kewarganegaraan atau "eligible to work"
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 *   T: Kenapa nilai dicocokkan persis, bukan dengan regex `\bcitizen\b`?
 *   J: Regex itu cocok dengan "Non-citizen" dan "Not a citizen" lalu menjawab Yes, sebuah klaim palsu yang bisa
 *      merugikan pelamar. Daftar persis (US_WORK_AUTHORIZED_VALUES) tidak punya celah itu.
 *   T: Apa yang terjadi bila lowongan berlokasi "Remote" atau "Austin, TX"?
 *   J: isUsJobLocation false karena countryFromLocation tidak menemukan nama negara, jadi tidak ada jawaban otomatis.
 *   T: Kenapa file ini terpisah dari applicant-fallbacks.ts?
 *   J: Menurut komentar lama di file ini, applicant-fallbacks.ts disalin byte demi byte ke paket worker. Menambah
 *      kode di sana mematahkan tes kesamaan salinan, jadi aturan baru ditaruh di file sendiri.
 */
// countryFromLocation(teks lokasi) = nama negara dari teks lokasi ("Austin, TX, United States" -> "United States"),
// atau null bila tidak jelas. Berasal dari applicant-fallbacks.ts.
import { countryFromLocation } from './applicant-fallbacks.js'

/**
 * Aturan bersama untuk kolom `user_automation_settings.us_citizenship`, dipakai planner ekstensi
 * (extension-planner.ts) dan pengisi formulir lama (form-autofill.service.ts, lewat approval-answers.service.ts dan
 * POST /api/ai/fill-form), supaya keduanya sepakat.
 *
 * Kolom itu soal kewarganegaraan Amerika Serikat, teks bebas, tanpa daftar pilihan. Aturannya:
 *   1. Hanya dipakai untuk lowongan yang negaranya jelas Amerika Serikat (dari teks `jobs.location`). Negara lain,
 *      lokasi tanpa nama negara ("Remote", "Austin, TX"), atau lokasi kosong: tidak dijawab, pengguna ditanya.
 *   2. Nilai kolom dicocokkan persis (sesudah dinormalkan), bukan dengan pola kata. Pola `\bcitizen\b` cocok dengan
 *      "Non-citizen" dan "Not a citizen", lalu menjawab Yes.
 *   3. Kolom kosong atau nilai di luar daftar tidak pernah memicu jawaban "Yes" maupun jawaban cadangan seperti
 *      "Decline" atau opsi pertama.
 *
 * Berkas ini sengaja terpisah dari applicant-fallbacks.ts: berkas itu disalin byte demi byte ke paket worker.
 */

// Set = himpunan nilai unik dengan pencarian cepat. Isinya kata yang dianggap jawaban "ya" (Inggris dan Indonesia).
const YES_LIKE = new Set(['yes', 'ya', 'iya', 'true', 'y', 'setuju', 'i agree'])

/**
 * Apakah teks berarti "ya". Langkah: trim, huruf kecil, buang titik/tanda seru/spasi di akhir (`/[.!\s]+$/`: kelas
 * karakter `[...]` berisi titik, "!", dan spasi; `+` = satu atau lebih; `$` = di akhir teks), lalu cek ada di YES_LIKE.
 * Contoh: "Yes." true, "iya!" true, "Maybe" false.
 */
export const isYesLike = (s: string): boolean => YES_LIKE.has(s.trim().toLowerCase().replace(/[.!\s]+$/, ''))

/**
 * Nilai persis (sesudah dinormalkan) yang berarti pengguna berhak bekerja di Amerika Serikat tanpa sponsor visa.
 * Sengaja daftar nilai persis, bukan pola kata.
 */
// ReadonlySet<string> = himpunan yang tidak boleh diubah isinya. Hanya nilai persis ini (sesudah normalizeCitizenshipValue)
// yang dianggap berhak bekerja di AS. Kalau diubah: menambah "visa" atau "h1b" di sini berarti Applify mulai menjawab Yes
// untuk pemegang visa, padahal mereka biasanya butuh sponsor; menambah kata longgar membuka kembali bug "Non-citizen".
export const US_WORK_AUTHORIZED_VALUES: ReadonlySet<string> = new Set([
  'citizen',  // warga negara
  'us citizen',  // warga negara AS
  'united states citizen',  // warga negara Amerika Serikat
  'american citizen',  // warga negara Amerika
  'permanent resident',  // penduduk tetap
  'us permanent resident',  // penduduk tetap AS
  'lawful permanent resident',  // penduduk tetap sah
  'green card',  // kartu hijau
  'green card holder',  // pemegang kartu hijau
  'us green card holder',  // pemegang kartu hijau AS
])

/**
 * Menormalkan teks status kewarganegaraan agar bisa dibandingkan persis.
 * Rantai: String(raw ?? '') (null/undefined jadi teks kosong) -> huruf kecil -> buang titik (`/\./g`, jadi "U.S." -> "us")
 * -> tanda hubung dan garis bawah jadi spasi (`/[-_]+/g`) -> spasi berulang jadi satu -> trim -> buang tanda seru dan
 * spasi di akhir. Contoh: "US-Citizen!" -> "us citizen"; "Green_Card" -> "green card".
 */
export const normalizeCitizenshipValue = (raw: unknown): string =>
  // Null atau undefined menjadi teks kosong.
  String(raw ?? '')
    // Huruf kecil.
    .toLowerCase()
    // Buang titik ("U.S." menjadi "US").
    .replace(/\./g, '')
    // Garis bawah dan tanda hubung menjadi spasi.
    .replace(/[-_]+/g, ' ')
    // Rapatkan spasi.
    .replace(/\s+/g, ' ')
    // Buang spasi pinggir.
    .trim()
    // Buang tanda seru dan spasi di akhir.
    .replace(/[!\s]+$/, '')

/** True hanya bila teks lokasi lowongan menyebut Amerika Serikat dengan jelas ("..., United States", "..., USA"). */
export function isUsJobLocation(jobLocation: unknown): boolean {
  // Hanya string yang diteruskan (nilai lain dianggap ''). Syaratnya nama negara hasil deteksi PERSIS 'United States';
  // lokasi tanpa nama negara menghasilkan null sehingga hasilnya false (aman: pengguna ditanya).
  // Nama negara hasil deteksi lokasi harus persis "United States".
  return countryFromLocation(typeof jobLocation === 'string' ? jobLocation : '') === 'United States'
}

/**
 * Jawaban izin kerja ("Yes") yang boleh diturunkan dari `us_citizenship`; kosong bila lowongan bukan di Amerika
 * Serikat (atau tidak jelas) atau nilai kolom di luar daftar persis.
 */
export function workAuthorizationFromUsCitizenship(usCitizenship: unknown, jobLocation: unknown): string {
  // Langkah: (1) lowongan harus jelas di AS, kalau tidak -> ''; (2) normalkan nilai kolom, kosong -> '';
  // (3) 'Yes' bila nilai ada di US_WORK_AUTHORIZED_VALUES atau berbunyi "ya" (isYesLike), selain itu ''.
  // Kalau diubah: menghapus cek lokasi membuat pengguna ber-status "US citizen" dijawabkan Yes di lowongan negara lain.
  // Lowongan tidak jelas di AS: tidak ada jawaban.
  if (!isUsJobLocation(jobLocation)) return ''
  // Normalkan nilai kewarganegaraan pengguna.
  const value = normalizeCitizenshipValue(usCitizenship)
  // Kosong: tidak ada jawaban.
  if (!value) return ''
  // "Yes" bila nilai ada di daftar berhak bekerja atau berbunyi "ya"; selain itu kosong (pengguna ditanya).
  return US_WORK_AUTHORIZED_VALUES.has(value) || isYesLike(value) ? 'Yes' : ''
}

// Hasil jawaban formulir: value = teks yang akan diisikan ('' berarti tidak ada); confidence = tingkat keyakinan 0-1
// yang dipakai pemanggil untuk memutuskan jawaban itu boleh dipasang otomatis atau dijadikan pertanyaan ke pengguna.
export interface CitizenshipFormAnswer {
  value: string  // teks yang akan diisikan ('' berarti tidak ada)
  /** 0 berarti "tidak ada jawaban yang aman": pengguna ditanya, sama seperti kota dan sponsor visa yang kosong. */
  confidence: number
}

// Jawaban "tidak ada yang aman": value kosong dan confidence 0 (pemanggil menjadikannya pertanyaan untuk pengguna).
const NO_ANSWER: CitizenshipFormAnswer = { value: '', confidence: 0 }
// Tingkat keyakinan untuk jawaban yang cocok persis (0.9, bukan 1: tetap ada kemungkinan label pertanyaan disalahartikan).
const MATCHED_CONFIDENCE = 0.9

/**
 * Jawaban untuk pertanyaan formulir "kewarganegaraan" atau "eligible to work".
 *   - Lowongan bukan di Amerika Serikat, atau tidak jelas: kosong.
 *   - Ada daftar pilihan: hanya pilihan yang persis sama dengan nilai pengguna, atau pilihan Yes bila nilai pengguna
 *     berarti berhak bekerja. Tanpa kecocokan: kosong (tidak ada pilihan pertama atau "Decline" yang diada-adakan).
 *   - Tanpa daftar pilihan: "Yes" untuk pertanyaan "eligible to work" bila berhak; untuk pertanyaan kewarganegaraan,
 *     nilai pengguna apa adanya, hanya bila nilainya termasuk daftar berhak bekerja.
 */
export function citizenshipFormAnswer(args: {
  usCitizenship: unknown  // kewarganegaraan atau status kerja AS pengguna
  jobLocation: unknown  // lokasi lowongan
  options?: string[]  // pilihan formulir (opsional)
  eligibleToWork?: boolean  // pertanyaan "eligible to work" (opsional)
}): CitizenshipFormAnswer {
  // Langkah kerja:
  //   1. Lowongan bukan di AS atau tidak jelas -> NO_ANSWER. Nilai kolom kosong -> NO_ANSWER.
  //   2. `authorized` = true bila nilai pengguna membuktikan berhak bekerja di AS (lewat workAuthorizationFromUsCitizenship).
  //   3. Bila formulir punya daftar pilihan: ambil pilihan yang PERSIS sama dengan nilai pengguna (setelah normalisasi);
  //      kalau tidak ada dan pengguna berhak bekerja, ambil pilihan "Yes"; selain itu NO_ANSWER (tidak ada tebakan
  //      pilihan pertama atau "Decline").
  //   4. Tanpa daftar pilihan: pertanyaan "eligible to work" dijawab 'Yes' bila berhak; pertanyaan kewarganegaraan dijawab
  //      dengan nilai pengguna apa adanya, hanya bila nilainya termasuk daftar berhak bekerja.
  // Kalau diubah: bila cabang `exact` dibuang, pilihan seperti "US Citizen" tidak pernah terpilih walau nilainya sama.
  // Lowongan bukan di AS atau tidak jelas: tidak ada jawaban aman.
  if (!isUsJobLocation(args.jobLocation)) return NO_ANSWER
  // Nilai kolom dari pengguna.
  const raw = String(args.usCitizenship ?? '').trim()
  // Nilai yang dinormalkan.
  const norm = normalizeCitizenshipValue(raw)
  // Kosong: tidak ada jawaban.
  if (!norm) return NO_ANSWER

  // Berhak bekerja di AS menurut aturan di atas?
  const authorized = workAuthorizationFromUsCitizenship(raw, args.jobLocation) === 'Yes'
  // Bersihkan daftar pilihan: bila `options` array, ubah tiap elemen ke string dan buang yang kosong; kalau bukan array -> [].
  const options = Array.isArray(args.options) ? args.options.map((o) => String(o)).filter((o) => o.trim() !== '') : []

  // Formulir punya daftar pilihan.
  if (options.length > 0) {
    // `find` mengembalikan elemen PERTAMA yang cocok (atau undefined). Dibandingkan sesudah kedua sisi dinormalkan.
    const exact = options.find((o) => normalizeCitizenshipValue(o) === norm)
    // Ada pilihan yang persis sama dengan nilai pengguna: pilih itu.
    if (exact) return { value: exact, confidence: MATCHED_CONFIDENCE }
    // Tidak ada yang sama, tetapi pengguna berhak bekerja.
    if (authorized) {
      // Cari pilihan "Yes".
      const yes = options.find((o) => isYesLike(o))
      // Ketemu: pilih itu (keyakinan 0.9).
      if (yes) return { value: yes, confidence: MATCHED_CONFIDENCE }
    }
    // Selain itu: tidak ada jawaban aman (pengguna ditanya).
    return NO_ANSWER
  }

  // Tanpa pilihan, pertanyaan "eligible to work": Yes bila berhak; selain itu tidak ada jawaban.
  if (args.eligibleToWork) return authorized ? { value: 'Yes', confidence: MATCHED_CONFIDENCE } : NO_ANSWER
  // Pertanyaan status kewarganegaraan: nilai pengguna apa adanya, hanya bila termasuk daftar berhak bekerja.
  return US_WORK_AUTHORIZED_VALUES.has(norm) ? { value: raw, confidence: MATCHED_CONFIDENCE } : NO_ANSWER
}
