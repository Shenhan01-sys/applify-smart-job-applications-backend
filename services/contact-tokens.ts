/**
 * services/contact-tokens.ts: menyembunyikan email dan nomor telepon pengguna dari model AI dengan token pengganti.
 *
 * PERAN FILE
 * Saat Applify meminta model bahasa (LLM) menulis atau menilai CV, email dan nomor telepon asli tidak boleh ikut dikirim ke penyedia AI (audit privasi).
 * Solusinya: di prompt, kontak diganti token `{{email}}` dan `{{phone}}`; model menulis token itu di baris kontak CV; sesudah jawaban kembali, server memasang
 * nilai asli ke token (`fillContactTokens`). Untuk arah sebaliknya (teks CV pengguna yang akan dinilai model), kontaknya disamarkan dulu (`maskContact`).
 *
 * POSISI DI ALUR APPLIFY
 * - Hanya dipakai services/ai-pipeline.service.ts: `contactPromptValue` dan konstanta token saat merakit prompt CV, `fillContactTokens` saat menerima
 *   jawaban model sebelum validasi, `maskContact` saat teks CV dikirim untuk dinilai ulang. Rute yang memicunya: api/routes/ai.ts dan api/routes/approval.ts
 *   (lewat ai-pipeline.service.ts).
 * - File ini tidak mengimpor modul lain.
 *
 * ANALOGI LARAVEL
 * Mirip pola "placeholder" pada template email/Blade: teks berisi `{{ nama }}` lalu diganti nilai asli di akhir. Bedanya, penggantinya dipakai sebagai perisai privasi.
 *
 * DAFTAR ISI
 * - EMAIL_TOKEN, PHONE_TOKEN: teks token.
 * - EMAIL_TOKEN_RE, PHONE_TOKEN_RE: regex pencari token (toleran spasi dan huruf besar/kecil).
 * - EMAIL_RE, PHONE_RE: regex pencari email dan nomor telepon di teks bebas.
 * - contactPromptValue(value, token): isi baris profil untuk prompt.
 * - fillContactTokens(text, contact): pasang nilai asli ke token dan rapikan pemisah.
 * - maskContact(text): ganti email dan telepon di teks dengan `[email]` dan `[telepon]`.
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa tidak kirim saja email asli ke model? Privasi: data kontak tidak diperlukan model untuk menulis isi CV, dan tidak boleh keluar ke pihak ketiga.
 * 2. Bagaimana kalau model lupa menulis token atau mengubah bentuknya? Regex token menerima variasi spasi dan huruf besar ({{ Email }}); bila token tidak ada, teks dikembalikan apa adanya.
 * 3. Kenapa `fillContactTokens` membersihkan pemisah seperti `|` dan koma? Bila pengguna tidak punya telepon, token dibuang dan sisa pemisah ("A | | B") harus dirapikan.
 */
/**
 * Email dan nomor telepon pengguna tidak dikirim ke model bahasa (audit privasi 25 November 2026).
 * Model menulis token {{email}} dan {{phone}} di baris kontak CV; nilai asli dipasang sesudah jawaban model
 * diterima, sebelum validasi. Teks CV yang dinilai ulang oleh model juga disamarkan lebih dulu.
 */
// Token pengganti yang ditulis model di baris kontak CV. Tanda `{{ }}` dipilih agar mudah dikenali (tidak muncul di CV biasa).
export const EMAIL_TOKEN = '{{email}}'
export const PHONE_TOKEN = '{{phone}}'  // token pengganti telepon; model hanya melihat token ini, bukan nomor asli

// Regex pencari token email. `\{\{` dan `\}\}` = tanda kurung kurawal ganda literal (kurawal harus di-escape), `\s*` = nol atau lebih spasi di dalamnya, `email` = kata kuncinya.
// Flag `g` = ganti SEMUA kemunculan, `i` = abaikan huruf besar/kecil. Jadi `{{email}}`, `{{ Email }}`, dan `{{EMAIL}}` semuanya cocok.
const EMAIL_TOKEN_RE = /\{\{\s*email\s*\}\}/gi
// Sama seperti di atas, tetapi kata kuncinya `(?:phone|telepon)`: grup tanpa penangkapan berisi dua pilihan, sehingga `{{phone}}` maupun `{{telepon}}` diterima.
const PHONE_TOKEN_RE = /\{\{\s*(?:phone|telepon)\s*\}\}/gi
// Regex email di teks bebas: `[\w.+-]+` = bagian sebelum @ (huruf, angka, garis bawah, titik, plus, strip; satu atau lebih), `@`, `[\w-]+` = label domain pertama,
// `(?:\.[\w-]+)+` = satu atau lebih ".label" berikutnya (wajib ada minimal satu titik). Flag `g` = semua kemunculan. Bersifat longgar karena tujuannya menyamarkan, bukan memvalidasi.
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g
// Penjelasan regex `PHONE_RE` (dua alternatif dipisah `|`):
// Alternatif 1, nomor berawalan plus: `\+\d{1,3}` = tanda plus dan kode negara 1 sampai 3 digit; `[ \t.-]?` = satu pemisah opsional (spasi, tab, titik, strip);
// `\(?` = kurung buka opsional; `\d` = digit pertama; `[\d \t().-]{6,16}` = 6 sampai 16 karakter berupa digit, spasi, tab, kurung, titik, atau strip; `\d` = harus berakhir digit.
// Alternatif 2, nomor lokal Indonesia: `\b` = batas kata; `(?:62|0)8` = awalan 62 atau 0 lalu 8 (08xx atau 628xx, nomor seluler); `[\d \t.-]{7,14}\d` = 7 sampai 14 karakter digit/pemisah lalu digit penutup.
// Tanpa awalan khusus, rentang seperti "2019 - 2023" tidak cocok sehingga tahun di CV tidak ikut disamarkan.
// Hanya pola nomor telepon yang jelas (awalan +, 62, atau 08), supaya rentang tahun "2019 - 2023" tidak ikut tersamar.
// Pemisah hanya spasi atau tab, supaya penyamaran tidak menyeberang ke baris berikutnya.
const PHONE_RE = /(?:\+\d{1,3}[ \t.-]?\(?\d[\d \t().-]{6,16}\d|\b(?:62|0)8[\d \t.-]{7,14}\d)/g

// contactPromptValue: nilai yang ditulis di baris "Email:" atau "Phone:" pada prompt.
//
// Parameter: `value` (email/telepon asli atau kosong), `token` (token yang sesuai). Nilai kembali: string.
// Aturan: bila `value` ada dan bukan hanya spasi, kembalikan token + instruksi bahasa Inggris agar model menyalin token persis;
// bila kosong, kembalikan `(not provided)` agar model tidak mengarang kontak.
// Efek samping: tidak ada. Catatan: nilai asli TIDAK pernah dimasukkan ke string hasil.
// Kalau diubah: bila fungsi mengembalikan `value` mentah, email dan telepon asli bocor ke penyedia AI.
/** Baris profil untuk prompt: token bila nilainya ada, "(not provided)" bila kosong. */
export function contactPromptValue(value: string | null | undefined, token: string): string {
  return value && String(value).trim() ? `${token} (the real value is filled in by the system; copy the token exactly)` : '(not provided)'  // ada nilai: kembalikan token beserta perintah menyalinnya persis; kosong: "(not provided)"
}

// fillContactTokens: mengganti token di teks jawaban model dengan email dan telepon asli, lalu merapikan sisa pemisah.
//
// Parameter: `text` = jawaban model; `contact` = objek `{ email?, phone? }` (boleh null/tidak ada). Nilai kembali: teks yang sudah terisi.
//
// Langkah kerja:
// 1. Bila `text` kosong, kembalikan apa adanya.
// 2. Pangkas (`trim`) email dan telepon; `?? ''` mengubah null/undefined menjadi string kosong.
// 3. Ganti token email lalu token telepon (nilai kosong berarti token dihapus).
// 4. Bila hasilnya sama dengan teks asal (tidak ada token), kembalikan teks asal tanpa merapikan apa pun (agar teks CV lain tidak terubah).
// 5. Bila ada perubahan, rapikan PER BARIS: buang pemisah ganda, pemisah di awal atau akhir baris, label menggantung ("Email:" tanpa isi), lalu `trimEnd`.
//
// Kasus tepi: pengguna tanpa telepon: "A | {{phone}} | B" menjadi "A | | B" lalu dirapikan menjadi "A | B".
// Efek samping: tidak ada (fungsi murni).
// Kalau diubah: bila langkah 4 dibuang, setiap teks yang diproses ikut "dirapikan" walau tidak berisi token, dan pemisah yang sengaja ada di CV bisa hilang.
/** Memasang nilai asli ke token. Token tanpa nilai dibuang, beserta pemisah yang jadi menggantung. */
export function fillContactTokens(text: string, contact: { email?: string | null; phone?: string | null }): string {
  if (!text) return text  // teks kosong: kembalikan apa adanya
  const email = (contact.email ?? '').trim()  // email asli, spasi dibuang
  const phone = (contact.phone ?? '').trim()  // telepon asli, spasi dibuang
  // Dua `replace` berantai: `String.replace(regex, nilai)`. Karena regex berflag `g`, semua token diganti, bukan hanya yang pertama.
  const filled = text.replace(EMAIL_TOKEN_RE, email).replace(PHONE_TOKEN_RE, phone)
  if (filled === text) return text  // tidak ada token yang diganti: tidak perlu pembersihan
  return filled  // ada token yang diganti: lanjut membersihkan sisa pemisah
    // Pembersihan dilakukan per baris (`split('\n')` lalu `map` lalu `join('\n')`) supaya penghapusan pemisah tidak menyeberang ke baris lain.
    .split('\n')
    .map((line) => line  // bersihkan tiap baris sendiri
      // Dua atau lebih pemisah berturut-turut (`|`, `•`, `·`, atau koma, masing-masing boleh diapit spasi) diganti satu ` | `. `{2,}` = dua kali atau lebih.
      .replace(/(\s*[|•·,]\s*){2,}/g, ' | ')
      // Buang pemisah yang tersisa di AWAL baris (`^` = awal baris).
      .replace(/^\s*[|•·,]\s*/, '')
      // Buang pemisah yang tersisa di AKHIR baris (`$` = akhir baris).
      .replace(/\s*[|•·,]\s*$/, '')
      // Buang label menggantung: kata Email/E-mail/Phone/Telepon/HP + titik dua yang diikuti (lookahead `(?=\||$)`, mengintip tanpa memakan) tanda `|` atau akhir baris, artinya labelnya tanpa nilai. Flag `i` = abaikan huruf besar/kecil.
      .replace(/\b(?:Email|E-mail|Phone|Telepon|HP)\s*:\s*(?=\||$)/gi, '')
      // Pass kedua: setelah label dibuang, bisa muncul lagi `| |`; gabungkan lagi menjadi satu ` | `.
      .replace(/(\s*\|\s*){2,}/g, ' | ')
      // Dua alternatif dipisah `|` di dalam regex: pipa di awal baris ATAU pipa di akhir baris; keduanya dibuang. Flag `g` agar kedua sisi sempat diproses.
      .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
      .trimEnd())  // buang spasi di akhir baris
    .join('\n')  // gabung baris kembali dengan baris baru
}

// maskContact: mengganti email dan nomor telepon di teks dengan `[email]` dan `[telepon]` sebelum teks dikirim ke model.
//
// Parameter: `text`. Nilai kembali: teks yang sudah disamarkan (teks kosong dikembalikan apa adanya). Efek samping: tidak ada.
// Dipakai pada teks CV pengguna yang akan dinilai ulang oleh model (ai-pipeline.service.ts).
// Kalau diubah: melonggarkan `PHONE_RE` bisa ikut menyamarkan angka lain (tahun, nominal gaji); mengetatkannya bisa membuat nomor telepon tertentu lolos ke model.
/** Menyamarkan email dan nomor telepon di teks yang akan dikirim ke model. */
export function maskContact(text: string): string {
  if (!text) return text  // teks kosong: kembalikan apa adanya
  return text.replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[telepon]')  // ganti email dengan `[email]` dan telepon dengan `[telepon]`
}
