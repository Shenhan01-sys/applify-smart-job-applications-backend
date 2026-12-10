/**
 * services/approval-card-reasons.ts: menambahkan "alasan" pada kartu pertanyaan pribadi yang terikat negara (contoh kartu "Butuh sponsor visa?") di layar /approvals.
 *
 * PERAN FILE
 * Kartu persetujuan berisi jawaban-jawaban yang akan dipakai melamar. Kartu seperti "Butuh sponsor visa?" hanya masuk akal bila lowongan di luar negara pelamar
 * atau deskripsinya menyebut visa/izin kerja. File ini menyaring kartu itu SAAT DIKIRIM KE LAYAR: kartu yang tidak relevan dibuang, kartu yang relevan diberi `reason`
 * (kalimat penjelas "Ditanya karena ..."). Alasan sengaja tidak disimpan di tabel, karena penyegaran kartu saat dibaca akan menghapusnya (lihat komentar lama di bawah).
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/approval.ts (pembantu `explainCards`, dipakai saat daftar/detail persetujuan dibaca oleh frontend). Baris `approval_requests` di database TIDAK diubah.
 * - Memanggil: services/country-bound-questions.ts (`COUNTRY_BOUND_QUESTIONS`, `explainCountryBound`: aturan relevan-atau-tidak) dan services/approval-answers.service.ts
 *   (`COUNTRY_QUESTION`, `mergeProfileIntoSettings`, tipe `AnswersDb`/`ApprovalAnswer`).
 *
 * ANALOGI LARAVEL
 * Mirip API Resource / accessor yang mengubah model sebelum dikirim sebagai JSON: data di database tetap, tetapi respons ditambah atau dikurangi (kartu dibuang, `reason` ditambah).
 *
 * DAFTAR ISI
 * - hasCountryBoundCard(row): apakah baris punya kartu terikat negara.
 * - countryFromCard(row): membaca negara dari kartu "Negara" pada baris.
 * - explainCountryBoundCards(db, userId, rows, warn): fungsi utama; mengembalikan salinan baris yang sudah disaring/diberi alasan.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak disimpan saja di kolom `answers` saat persetujuan dibuat? Karena `refreshApprovalAnswers` membangun ulang kartu dari pengaturan tanpa kolom `reason` saat dibaca, sehingga alasan yang tersimpan akan hilang pada pembacaan pertama.
 * 2. Apa yang terjadi bila database gagal dibaca? Fungsi tidak pernah melempar: ia mencatat peringatan dan mengembalikan baris apa adanya.
 * 3. Berapa query yang dijalankan? Maksimal tiga paralel (`jobs`, `user_automation_settings`, `profiles`), dan dua yang terakhir hanya bila ada kartu tanpa kartu "Negara".
 */
// Dari approval-answers.service.ts: `COUNTRY_QUESTION` (teks kartu "Negara"), `mergeProfileIntoSettings` (menggabungkan profil ke pengaturan untuk menurunkan negara), dan tipe `AnswersDb` (klien database sempit) serta `ApprovalAnswer` (bentuk satu kartu jawaban).
import { COUNTRY_QUESTION, mergeProfileIntoSettings, type AnswersDb, type ApprovalAnswer } from './approval-answers.service.js'  // `COUNTRY_QUESTION`: teks kartu "Negara"; `mergeProfileIntoSettings`: gabung profil ke pengaturan; `AnswersDb`/`ApprovalAnswer`: tipe database dan kartu jawaban (services/approval-answers.service.ts)
// Dari country-bound-questions.ts: himpunan teks kartu yang terikat negara dan `explainCountryBound(job, negaraPelamar)` yang mengembalikan `{ relevant, reason? }`.
import { COUNTRY_BOUND_QUESTIONS, explainCountryBound } from './country-bound-questions.js'  // `COUNTRY_BOUND_QUESTIONS`: himpunan teks kartu yang terikat negara; `explainCountryBound`: nilai `{ relevant, reason? }` (services/country-bound-questions.ts)

// STATUS UAT-049: DIPERBAIKI 2026-12-04 | unit+integrasi LOLOS (tests/country-bound-questions.test.ts, tests/country-bound-cards.test.ts) | E2E BELUM
/**
 * Alasan di kartu pribadi yang terikat negara (UAT-049 / REQ-057). Kartu "Butuh sponsor visa?" hanya dibuat saat
 * persetujuan dibuat bila relevan (standardQuestions). Alasannya sendiri dihitung di sini, saat persetujuan dikirim ke
 * layar, bukan disimpan di approval_requests.answers: penyegaran kartu saat dibaca (refreshApprovalAnswers) membangun
 * ulang kartu berbasis pengaturan tanpa kolom `reason`, jadi alasan yang disimpan akan terhapus pada pembacaan pertama.
 *
 * Persetujuan pending yang dibuat sebelum perbaikan ini masih menyimpan kartu visa untuk semua lowongan. Pada layar,
 * kartu itu dibuang bila tidak relevan dan diberi alasan bila relevan, memakai aturan yang sama dengan pembuatan.
 * Baris approval_requests tidak diubah. Tidak pernah melempar: gagal membaca lowongan atau pengaturan mengembalikan baris apa adanya.
 *
 * Negara pelamar diambil dari kartu "Negara" pada baris itu sendiri, yang sudah disegarkan dari pengaturan dan profil
 * (jadi alasan memakai negara yang sama dengan yang dilihat pengguna, dan pengaturan tidak dibaca dua kali per permintaan).
 * Baris tanpa kartu itu (mis. kartu dari klien) memakai pembacaan pengaturan dan profil, sekali per permintaan.
 */

/**
 * hasCountryBoundCard: apakah `row.answers` (array kartu) memuat minimal satu kartu yang `question`-nya termasuk `COUNTRY_BOUND_QUESTIONS`.
 * `Array.isArray(...) && row.answers.some(...)`: `some` berhenti begitu menemukan satu yang cocok. `a &&` melindungi dari elemen null. Fungsi murni.
 */
const hasCountryBoundCard = (row: Record<string, any>): boolean =>
  Array.isArray(row?.answers) && row.answers.some((a: any) => a && COUNTRY_BOUND_QUESTIONS.has(a.question))  // ada larik `answers` dan salah satunya kartu terikat negara (`some` benar bila ada satu yang cocok)

// countryFromCard: mencari kartu "Negara" di `row.answers` lewat `find`; mengembalikan jawabannya sebagai teks (`''` bila kosong), atau `null` bila baris tidak punya kartu itu.
// Perbedaan `null` dan `''` penting: `null` = tidak ada kartu, perlu membaca pengaturan; `''` = kartu ada tetapi negara belum terisi.
/** Jawaban kartu "Negara" pada baris; null bila baris tidak punya kartu itu. */
function countryFromCard(row: Record<string, any>): string | null {
  const card = (row.answers as any[]).find((a) => a && a.question === COUNTRY_QUESTION)  // cari kartu "Negara" di daftar jawaban
  return card ? String(card.answer ?? '') : null  // ada: jawabannya sebagai teks (bisa kosong); tidak ada kartu: null (beda arti dengan teks kosong)
}

/**
 * explainCountryBoundCards: menyaring dan memberi alasan pada kartu terikat negara untuk sekumpulan baris persetujuan.
 *
 * Generik `<T extends Record<string, any>>`: fungsi bekerja untuk tipe baris apa pun yang berupa objek; hasilnya bertipe sama (`T[]`).
 * Parameter: `db` (klien Supabase), `userId`, `rows` (baris approval_requests), `warn` (fungsi pencatat peringatan; bawaannya `console.warn`).
 * Nilai kembali: array baris baru (baris asli tidak diubah). Tidak pernah melempar galat.
 *
 * Langkah kerja:
 * 1. Pilih "kandidat": baris yang punya kartu terikat negara DAN `job_id` string tidak kosong. Bila tidak ada kandidat, kembalikan `rows` apa adanya (tanpa query).
 * 2. Kumpulkan `job_id` unik (`new Set` lalu spread) dan tentukan `needFallback`: apakah ada kandidat tanpa kartu "Negara".
 * 3. Jalankan tiga query PARALEL dengan `Promise.all`:
 *    - Padanan SQL: `SELECT id, location, description FROM jobs WHERE id IN (...)`.
 *    - bila perlu: `SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1` dan `SELECT * FROM profiles WHERE id = ? LIMIT 1`.
 *    `Promise.resolve(null)` dipakai sebagai pengganti query yang tidak diperlukan agar bentuk hasil `Promise.all` tetap sama.
 * 4. Bila salah satu query galat: catat peringatan dan kembalikan `rows` apa adanya.
 * 5. Bangun peta `jobs` (id -> baris lowongan). Bila perlu negara cadangan: `mergeProfileIntoSettings(pengaturan, profil).settings.country`.
 * 6. Untuk tiap baris kandidat: ambil lowongannya (tidak ketemu = baris apa adanya), hitung `explainCountryBound(lowongan, negara)`; lalu pada `answers`: kartu terikat negara DIBUANG bila `relevant` false (mengembalikan `[]`), atau diberi `reason` bila true. `flatMap` dipakai karena satu kartu bisa menjadi nol atau satu kartu.
 *
 * Efek samping: hanya membaca database (SELECT). Tidak mengubah baris asli.
 * Kalau diubah: bila `return rows` pada galat diganti `throw`, satu kegagalan baca membuat seluruh daftar persetujuan error; bila `relevant` diabaikan, kartu visa muncul di semua lowongan (perilaku sebelum perbaikan).
 */
export async function explainCountryBoundCards<T extends Record<string, any>>(
  db: AnswersDb,  // klien database (bentuk minimal)
  userId: string,  // id pemilik persetujuan
  rows: T[],  // baris persetujuan yang akan diperkaya
  warn: (message: string, err?: unknown) => void = (m, e) => console.warn(m, (e as Error)?.message ?? e)  // penampung peringatan; bawaan mencetak ke konsol
): Promise<T[]> {  // hasil: baris yang sama, kartu terikat negara sudah diberi alasan atau dibuang
  // Tipe guard ringan: `typeof r.job_id === 'string' && r.job_id` memastikan `job_id` string tidak kosong sebelum dipakai sebagai kunci.
  const candidates = rows.filter((r) => hasCountryBoundCard(r) && typeof r.job_id === 'string' && r.job_id)  // baris yang punya kartu terikat negara dan `job_id` berupa teks tak kosong
  if (candidates.length === 0) return rows  // tidak ada kandidat: kembalikan baris apa adanya (tanpa query)

  // Deklarasi `let` tanpa nilai awal, diisi di dalam `try`; TypeScript mengizinkannya karena setiap jalur selain galat mengisinya sebelum dipakai (pada galat fungsi sudah `return`).
  let jobs: Map<string, { location?: unknown; description?: unknown }>
  let fallbackCountry: unknown  // negara cadangan dari pengaturan atau profil (diisi di dalam try)
  try {  // galat database ditangkap di `catch`
    // `[...new Set(daftar)]` = trik membuang duplikat: Set menyimpan nilai unik, spread mengubahnya kembali menjadi array.
    const jobIds = [...new Set(candidates.map((r) => r.job_id as string))]  // id lowongan unik dari kandidat
    const needFallback = candidates.some((r) => countryFromCard(r) === null)  // butuh negara cadangan bila ada kandidat tanpa kartu "Negara"
    // Destructuring array dari `Promise.all`: hasil ketiga query diterima berurutan sebagai `jobsRes`, `settingsRes`, `profileRes`. Ketiganya berjalan bersamaan sehingga waktu total = query terlama.
    const [jobsRes, settingsRes, profileRes] = await Promise.all([
      db.from('jobs').select('id, location, description').in('id', jobIds),  // SELECT id, location, description FROM jobs WHERE id IN (...)
      needFallback ? db.from('user_automation_settings').select('*').eq('user_id', userId).maybeSingle() : Promise.resolve(null),  // SELECT * FROM user_automation_settings WHERE user_id = ? LIMIT 1 (hanya bila perlu)
      needFallback ? db.from('profiles').select('*').eq('id', userId).maybeSingle() : Promise.resolve(null),  // SELECT * FROM profiles WHERE id = ? LIMIT 1 (hanya bila perlu)
    ])
    // Ambil galat pertama yang ada (`?.` aman terhadap hasil null, `??` memilih yang pertama tidak null).
    const failed = jobsRes?.error ?? settingsRes?.error ?? profileRes?.error  // galat pertama dari ketiga query, bila ada
    if (failed) {  // ada query yang gagal
      warn('[approval-answers] alasan kartu visa tidak dihitung (data tidak terbaca):', failed)  // catat peringatan (kartu tidak dihitung ulang, bukan fatal)
      return rows  // kembalikan baris apa adanya
    }
    // Membuat peta dari array pasangan `[id, baris]`. `as const` pada pasangan membuat TypeScript memperlakukannya sebagai tuple `[string, any]`, bukan array biasa (syarat konstruktor Map).
    jobs = new Map((jobsRes?.data ?? []).map((j: any) => [String(j.id), j] as const))  // peta id lowongan ke barisnya
    if (needFallback) fallbackCountry = mergeProfileIntoSettings(settingsRes?.data ?? {}, profileRes?.data ?? null).settings.country  // negara cadangan: gabung pengaturan dan profil lalu ambil negaranya
  } catch (e) {  // galat tak terduga
    warn('[approval-answers] alasan kartu visa tidak dihitung (data tidak terbaca):', e)  // catat peringatan
    return rows  // kembalikan baris apa adanya
  }

  // `rows.map` menghasilkan array BARU dengan jumlah elemen sama; baris non-kandidat dikembalikan apa adanya (`return row`).
  return rows.map((row) => {
    if (!candidates.includes(row)) return row  // bukan kandidat: tidak diubah
    const job = jobs.get(row.job_id as string)  // lowongan terkait baris ini
    if (!job) return row  // lowongan tak ditemukan: tidak diubah
    // `countryFromCard(row) ?? fallbackCountry`: pakai negara dari kartu bila ada (termasuk string kosong), jika tidak ada kartunya pakai negara cadangan dari pengaturan/profil.
    const verdict = explainCountryBound(job, countryFromCard(row) ?? fallbackCountry)  // tentukan relevan tidaknya kartu untuk lowongan ini; negara dari kartu, cadangan dari pengaturan
    const answers = (row.answers as ApprovalAnswer[]).flatMap((card) => {  // proses tiap kartu; `flatMap` meratakan hasil (larik kosong = kartu dibuang)
      if (!card || !COUNTRY_BOUND_QUESTIONS.has(card.question)) return [card]  // kartu biasa dikembalikan apa adanya
      // Spread `{ ...card, reason }` menyalin kartu lalu menambah/menimpa `reason`. Mengembalikan `[]` membuang kartu pada hasil `flatMap`.
      return verdict.relevant ? [{ ...card, reason: verdict.reason }] : []  // relevan: kartu diberi `reason`; tidak relevan: dibuang
    })
    return { ...row, answers }  // baris dengan daftar kartu baru
  })
}
