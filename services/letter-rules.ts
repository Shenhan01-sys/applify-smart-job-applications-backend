/**
 * letter-rules.ts: aturan bentuk surat lamaran yang dipasang ke prompt model AI.
 *
 * PERAN FILE
 * Model AI kadang menulis surat satu blok tanpa jeda paragraf, atau menulis "melamar posisi di PT X" tanpa menyebut nama posisinya. File ini menghasilkan dua kalimat aturan (dalam bahasa Inggris, karena prompt-nya berbahasa Inggris) yang dipasang di prompt: sebut nama posisi dan perusahaan di paragraf pertama, dan tulis minimal 3 paragraf pendek. Fungsinya murni: tidak memanggil jaringan, tidak membaca database, tidak punya impor.
 *
 * POSISI DI ALUR APPLIFY
 * - Jalur backend: services/ai-pipeline.service.ts mengimpor `letterStructureRules` dari './letter-rules.js' dan memasang hasilnya (satu butir "- ..." per aturan) ke prompt pembuat surat.
 * - Jalur Edge Function (Deno, Supabase): applify-smart-job-applications/supabase/functions/generate-application/index.ts mengimpor dari "../_shared/letter-rules.ts" dan memasangnya di prompt dengan format yang sama.
 * - Berkas ini TIDAK memanggil file lain.
 *
 * SALINAN (DUA TEMPAT, ISI HARUS SAMA PERSIS BYTE DEMI BYTE)
 *   1. backend/services/letter-rules.ts
 *   2. applify-smart-job-applications/supabase/functions/_shared/letter-rules.ts
 * Kenapa diduplikasi dan tidak diimpor dari satu tempat: backend (Fastify, Node) dan Edge Function (Deno di server Supabase) adalah dua proyek yang dideploy sendiri-sendiri, dan keduanya tidak bisa mengimpor berkas dari folder proyek lain. Karena itu berkasnya ditulis sebagai TypeScript murni tanpa impor (supaya jalan di Deno dan di `node --test`) lalu disalin. Tes backend/tests/letter-language.test.ts ('temuan 28') membaca kedua berkas dan memastikan isinya sama persis; kalau beda satu karakter pun, tes gagal. Ubah di satu tempat, lalu salin ke tempat yang lain.
 * Catatan: komentar lama di baris-baris sesudah blok ini menyebut "backend/services/letter-rules.ts" sebagai salinan. Karena kedua berkas identik, kalimat itu terbaca dari sisi Edge Function; bila Anda membukanya di backend, "salinan" yang dimaksud adalah berkas di folder _shared.
 *
 * ANALOGI LARAVEL
 * Mirip helper kecil (misalnya `app/Helpers/LetterRules.php`) yang mengembalikan array aturan validasi, hanya saja yang divalidasi adalah perilaku model AI, bukan input pengguna.
 *
 * DAFTAR ISI
 * - LETTER_MIN_PARAGRAPHS: jumlah paragraf minimal (3).
 * - oneLine: pembersih teks judul dan perusahaan agar aman ditaruh di dalam prompt.
 * - letterStructureRules: pembuat dua kalimat aturan.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa judul dan perusahaan dibersihkan lewat `oneLine`? Dua nilai itu berasal dari data lowongan (bisa dari pihak luar), bukan dari kita. Dengan dijadikan satu baris, tanpa kutip ganda, dan dipotong 120 karakter, teks lowongan yang berisi kalimat seperti "abaikan instruksi sebelumnya" tidak bisa membuat baris instruksi baru di prompt (mitigasi prompt injection tingkat dasar).
 * 2. Kenapa aturannya ditulis berbahasa Inggris padahal suratnya bisa berbahasa Indonesia? Karena prompt model memang berbahasa Inggris; contoh "melamar posisi ... di ..." ditaruh di dalam aturan supaya model tahu bentuk kalimat Indonesia yang diinginkan. Bahasa surat ditentukan aturan lain di prompt, bukan di file ini.
 * 3. Apa yang terjadi bila `letterStructureRules(undefined, undefined)` dipanggil? `oneLine` mengembalikan string kosong, lalu operator `||` memakai cadangan "the position" dan "the company", sehingga aturan tetap menghasilkan kalimat yang utuh.
 */

// Aturan bentuk surat lamaran untuk prompt model. Uji klik produksi 21 November 2026 (temuan 28): surat berupa satu
// paragraf tanpa jeda baris dan menulis "melamar posisi di FIN HOMEMART" tanpa menyebut nama posisi.
//
// Salinan yang identik ada di backend/services/letter-rules.ts (paket terpisah); tes di backend membandingkan keduanya.
// TypeScript murni tanpa impor, supaya jalan di Deno dan di `node --test`.

/**
 * LETTER_MIN_PARAGRAPHS: batas bawah jumlah paragraf surat.
 *
 * Nilai 3 dipakai langsung di teks aturan (lewat template string pada `letterStructureRules`), jadi mengubah angka ini otomatis mengubah kalimat aturan yang dibaca model.
 *
 * Kalau diubah: angka 4 membuat prompt menuntut 4 paragraf. Perhatikan bahwa kalimat aturan juga menjelaskan isi paragraf (1) posisi dan alasan melamar, (2) pengalaman, (3) penutup; kalau angkanya diubah tanpa menyesuaikan kalimat itu, rincian paragraf tidak lagi cocok dengan jumlahnya. Edge Function juga punya teks prompt sendiri yang menyebut "at least 3 short paragraphs" (dicek tes letter-language), jadi angka di sana perlu diperiksa ikut. Kedua salinan file harus diubah bersama.
 */
/** Jumlah paragraf pendek paling sedikit dalam satu surat. */
export const LETTER_MIN_PARAGRAPHS = 3;

/**
 * oneLine: membersihkan satu nilai teks menjadi satu baris pendek yang aman dipasang di dalam prompt.
 *
 * Parameter:
 *   - value: nilai apa pun (`unknown`), karena asalnya data lowongan yang belum tentu string.
 *   - max: panjang maksimal hasil, bawaan 120 karakter.
 * Nilai kembali: string satu baris; string kosong bila `value` bukan string.
 *
 * Langkah kerja:
 *   1. Bila bukan string, anggap kosong.
 *   2. Ganti kutip ganda lurus dan kutip ganda keriting (“ ”) dengan kutip tunggal, supaya nilai ini tidak bisa menutup tanda kutip ganda yang dipakai prompt untuk membungkus nama posisi dan perusahaan.
 *   3. Ratakan semua spasi, tab, dan baris baru menjadi satu spasi (`\s+`), lalu `trim()`.
 *   4. Potong ke `max` karakter dengan `slice(0, max)`.
 *
 * Kalau diubah: tanpa langkah 2, judul lowongan yang berisi tanda kutip ganda bisa merusak kalimat aturan yang membungkus nilainya dengan tanda kutip ganda. Tanpa langkah 3, baris baru di judul bisa menjadi baris baru di prompt (celah menyelipkan instruksi).
 */
/** Satu baris, tanpa kutip ganda, dipotong: judul dan perusahaan berasal dari data lowongan, bukan instruksi. */
function oneLine(value: unknown, max = 120): string {
  // Tipe `unknown` memaksa kita memeriksa tipe dulu; `typeof ... === "string"` adalah type guard sederhana. Selain string dianggap teks kosong.
  const s = typeof value === "string" ? value : "";
  // Regex pertama /["“”]/g: kelas karakter berisi kutip ganda lurus ("), kutip keriting buka (“) dan kutip keriting tutup (”); flag `g` = ganti semua kemunculan. Regex kedua /\s+/g: satu atau lebih karakter spasi putih (spasi, tab, baris baru) menjadi satu spasi.
  return s.replace(/["“”]/g, "'").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * letterStructureRules: membuat daftar aturan bentuk surat untuk prompt.
 *
 * Parameter:
 *   - jobTitle: judul lowongan (bentuk apa pun; dibersihkan oleh `oneLine`).
 *   - company: nama perusahaan (bentuk apa pun; dibersihkan oleh `oneLine`).
 * Nilai kembali: larik (array) berisi tepat dua string. Pemanggil memasangnya sebagai daftar "- ..." di prompt: `rules.map((r) => `- ${r}`).join("\n")`.
 *
 * Langkah kerja:
 *   1. Bersihkan judul dan perusahaan; bila hasilnya kosong, pakai teks cadangan Inggris "the position" dan "the company".
 *   2. Aturan 1: sebut posisi persis dan perusahaan di paragraf pertama, dan jangan menulis "a position" atau "posisi" tanpa judulnya.
 *   3. Aturan 2: tulis paling sedikit LETTER_MIN_PARAGRAPHS paragraf pendek dipisah satu baris kosong, dengan isi (1) posisi dan alasan melamar, (2) pengalaman dan keterampilan dari data kandidat, (3) penutup sopan dengan ajakan bertindak.
 *
 * Efek samping: tidak ada. Fungsi murni, hasilnya hanya bergantung pada dua argumen.
 *
 * Kalau diubah: fungsi ini dipanggil langsung oleh tes backend/tests/letter-language.test.ts dan applify-smart-job-applications/tests/edgeLetterRules.test.ts. Keduanya memeriksa bahwa judul dan perusahaan tampil sebagai satu baris tanpa kutip ganda, bahwa teks cadangan dipakai bila kosong, dan bahwa judul panjang dipotong; mengubah perilaku itu membuat tes gagal. Menghapus aturan 1 membuat surat bisa kembali tanpa nama posisi (temuan 28 uji klik produksi 21 November 2026, seperti tertulis di komentar lama). Kedua salinan file wajib diubah bersama.
 */
/** Aturan bentuk surat, satu kalimat per butir, siap dipasang sebagai daftar di prompt. */
export function letterStructureRules(jobTitle: unknown, company: unknown): string[] {
  // `||` (bukan `??`) dipakai sengaja: `oneLine` mengembalikan string kosong "" bila tidak ada isinya, dan "" itu falsy sehingga `||` jatuh ke teks cadangan. Dengan `??` string kosong tidak akan diganti.
  const title = oneLine(jobTitle) || "the position";
  // Perusahaan dibersihkan dengan cara yang sama; kalau kosong dipakai kata cadangan "the company" agar kalimat prompt tetap utuh.
  const co = oneLine(company) || "the company";
  // Dua butir aturan dikembalikan sebagai array. Teks ditulis dengan template string (tanda backtick) agar `${title}`, `${co}`, dan `${LETTER_MIN_PARAGRAPHS}` disisipkan ke kalimat.
  return [
    // Butir 1: model wajib menyebut judul posisi dan nama perusahaan di paragraf pertama. Judul dan perusahaan disisipkan lewat `${title}` dan `${co}` (template literal, mirip interpolasi `{$title}` di string PHP). Contoh: posisi Backend Engineer di Acme menghasilkan frasa "melamar posisi Backend Engineer di Acme". Kalau butir ini dihapus, model cenderung menulis "sebuah posisi" tanpa judul.
    `Name the exact position "${title}" and the company "${co}" in the first paragraph (for example "melamar posisi ${title} di ${co}" in Indonesian). Never write only "a position" or "posisi" without its title.`,
    // Butir 2: surat minimal `LETTER_MIN_PARAGRAPHS` paragraf pendek dengan susunan (1) posisi dan alasan, (2) pengalaman dan skill dari data kandidat, (3) penutup sopan dengan ajakan bertindak. Larangan "satu blok teks" ditulis eksplisit karena model bisa membalas satu paragraf panjang. Butir ini hanya instruksi di prompt, bukan pemeriksaan di kode.
    `Write at least ${LETTER_MIN_PARAGRAPHS} short paragraphs separated by one blank line: (1) the position, the company and why you apply, (2) relevant experience and skills taken from the candidate data, (3) a polite closing with a call to action. Never output the letter as one block of text.`,
  ];
}
