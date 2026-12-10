/**
 * services/byok-crypto.ts: enkripsi dan dekripsi kunci API LLM milik pengguna sendiri (fitur BYOK, "Bring Your Own Key").
 *
 * PERAN FILE
 * Pengguna boleh memasang kunci API model AI miliknya sendiri. Kunci itu disimpan di tabel `user_llm_keys` dalam bentuk TERENKRIPSI, tidak pernah sebagai teks biasa.
 * File ini menyediakan fungsi `encryptByokKey` (sebelum disimpan) dan `decryptByokKey` (saat kunci dipakai), memakai AES-256-GCM. Formatnya sama dengan token-crypto.ts dan
 * Edge Function yang memanggil model mendekripsi dengan rahasia yang sama, jadi format, turunan kunci, dan AAD adalah "kontrak" dua sisi yang tidak boleh diubah sembarangan.
 *
 * POSISI DI ALUR APPLIFY
 * - Dipanggil oleh api/routes/llm-keys.ts (prefix /api/llm-keys): `byokEncryptionReady` dan `encryptByokKey` saat pengguna menyimpan kunci; `decryptByokKey` saat kunci diuji/dipakai.
 * - Tidak mengimpor modul proyek lain; hanya modul bawaan Node `crypto`.
 * - Tes penjaga disebut di komentar BEKU di atas (tests/byok-crypto.test.ts dan lainnya). File berstatus BEKU: kodenya jangan diubah kecuali tugas menyebutnya.
 *
 * ANALOGI LARAVEL
 * Padanan langsung: `Crypt::encryptString()` / `Crypt::decryptString()` (AES dengan `APP_KEY`). Di sini rahasianya `BYOK_ENCRYPTION_KEY`, dan ada tambahan AAD yang mengikat ciphertext ke satu pengguna dan satu penyedia.
 *
 * DAFTAR ISI
 * - BYOK_MIN_SECRET_LENGTH, IV_LENGTH, TAG_LENGTH: konstanta.
 * - ByokBinding: pengikat (userId + provider).
 * - byokEncryptionReady(): apakah rahasia enkripsi terpasang.
 * - key32(), aad(binding): pembentuk kunci 32 byte dan AAD.
 * - encryptByokKey(plain, binding), decryptByokKey(b64, binding).
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * 1. Kenapa AES-GCM, bukan AES-CBC? GCM = enkripsi terautentikasi: selain merahasiakan, ia menghasilkan tag yang membuktikan data tidak diubah; dekripsi gagal bila ciphertext dimodifikasi.
 * 2. Apa gunanya AAD `applify-byok:v1:<userId>:<provider>`? Ciphertext yang disalin ke baris pengguna atau penyedia lain tidak bisa didekripsi, karena AAD tidak cocok.
 * 3. Apa yang terjadi bila `BYOK_ENCRYPTION_KEY` kosong atau pendek? `key32()` melempar galat (gagal-tertutup); tidak ada nilai bawaan. `byokEncryptionReady()` membiarkan rute menolak lebih awal.
 * 4. Kenapa IV (nonce) acak tiap enkripsi? Mengenkripsi kunci yang sama dua kali menghasilkan ciphertext berbeda dan IV tidak boleh dipakai ulang pada GCM dengan kunci yang sama.
 */
// BEKU sejak 2026-12-02 (fitur byok): sudah lolos uji. Jangan ubah kecuali tugas menyebut file ini.
// Tes penjaga: tests/byok-crypto.test.ts, tests/byok-guard.test.ts, tests/llm-keys-route.test.ts, tests/ai-providers.test.ts. Daftar beku: project/tests-registry.json bagian "frozen"; buka sementara lewat project/frozen-unlock.txt.
// Modul bawaan Node `crypto` (padanan fungsi enkripsi PHP `openssl_*`/`hash`): dipakai untuk SHA-256, bilangan acak (`randomBytes`), dan AES-GCM (`createCipheriv`/`createDecipheriv`).
import crypto from 'crypto'

// (Komentar di bawah adalah deskripsi desain dari penulis asli, dalam bahasa Inggris; ringkasannya ada di header file di atas.)
/**
 * Encryption of a user's own LLM API key (BYOK, table user_llm_keys).
 *
 * Format: base64(iv[12] | tag[16] | ciphertext), AES-256-GCM, the same layout as token-crypto.ts. The edge function
 * that calls the model decrypts it with the same secret, so the layout, the key derivation and the AAD below are a
 * contract between the two sides and must not change without a version bump.
 *
 *  - Secret: env BYOK_ENCRYPTION_KEY, separate from OAUTH_TOKEN_ENCRYPTION_KEY. Read per call (a test or a late
 *    `dotenv` load can set it after this module was imported). Fails closed: a missing secret or one shorter than 32
 *    characters throws, there is no default.
 *  - Key: sha256(secret), 32 bytes.
 *  - AAD: `applify-byok:v1:${userId}:${provider}`. A ciphertext copied to another user's row, or to another
 *    provider's row, no longer decrypts.
 *
 * No error thrown here contains the plaintext, the ciphertext or the secret.
 */

// Panjang minimum rahasia enkripsi (32 karakter). Dipakai `byokEncryptionReady` dan `key32`.
export const BYOK_MIN_SECRET_LENGTH = 32

// Panjang IV (initialization vector/nonce): 12 byte, ukuran standar yang disarankan untuk GCM.
const IV_LENGTH = 12
// Panjang tag autentikasi GCM: 16 byte.
const TAG_LENGTH = 16

// ByokBinding: pasangan yang mengikat ciphertext: `userId` dan `provider` (mis. 'openai'). Keduanya dimasukkan ke AAD.
export interface ByokBinding {
  userId: string  // id pengguna pemilik kunci
  provider: string  // kode penyedia
}

// byokEncryptionReady: true bila env `BYOK_ENCRYPTION_KEY` terpasang dan sepanjang minimal 32 karakter. Tidak melempar galat. Dipakai rute untuk gagal lebih awal sebelum kunci dikirim ke penyedia.
// `(process.env.X ?? '')` memakai string kosong bila env tidak ada, sehingga `.length` aman.
/** True when BYOK_ENCRYPTION_KEY is set and long enough. Lets a route fail early, before a provider is called. */
export function byokEncryptionReady(): boolean {
  return (process.env.BYOK_ENCRYPTION_KEY ?? '').length >= BYOK_MIN_SECRET_LENGTH  // siap bila env terpasang dan paling sedikit 32 karakter
}

// key32: turunan kunci AES 32 byte dari rahasia env. Membaca env SETIAP dipanggil (tes atau pemuatan `dotenv` yang terlambat tetap berhasil). Rahasia kurang dari 32 karakter = lempar galat.
// Kunci = SHA-256(rahasia) yang menghasilkan tepat 32 byte (256 bit), ukuran kunci AES-256. Pesan galat tidak memuat nilai rahasia.
function key32(): Buffer {
  const secret = process.env.BYOK_ENCRYPTION_KEY ?? ''  // rahasia dari env (kosong bila tidak ada)
  if (secret.length < BYOK_MIN_SECRET_LENGTH) {  // terlalu pendek
    throw new Error(`BYOK_ENCRYPTION_KEY is required and must be at least ${BYOK_MIN_SECRET_LENGTH} characters`)  // gagal tertutup; pesan tanpa nilai rahasia
  }
  return crypto.createHash('sha256').update(secret).digest()  // kunci AES-256 = SHA-256 dari rahasia (tepat 32 byte)
}

// aad: membentuk AAD (additional authenticated data) dari pengikat. `const { userId, provider } = binding ?? ({} as ByokBinding)` = destructuring dengan cadangan objek kosong bila `binding` null.
// userId dan provider wajib string tidak kosong; kalau tidak, lempar galat. Hasil: Buffer UTF-8 dari `applify-byok:v1:<userId>:<provider>`. `v1` = nomor versi format (kontrak dua sisi).
function aad(binding: ByokBinding): Buffer {
  const { userId, provider } = binding ?? ({} as ByokBinding)  // ambil id pengguna dan penyedia
  if (typeof userId !== 'string' || !userId || typeof provider !== 'string' || !provider) {  // keduanya wajib string tidak kosong
    throw new Error('byok crypto needs a userId and a provider')  // galat tanpa data
  }
  return Buffer.from(`applify-byok:v1:${userId}:${provider}`, 'utf8')  // AAD = teks tetap berisi id pengguna dan penyedia, mengikat ciphertext ke pemiliknya
}

// encryptByokKey: mengenkripsi satu kunci API.
//
// Parameter: `plain` (kunci asli), `binding` (userId, provider). Nilai kembali: string base64 dengan susunan `iv(12 byte) | tag(16 byte) | ciphertext`.
// Langkah: (1) turunkan kunci 32 byte; (2) bentuk AAD; (3) buat IV acak 12 byte; (4) buat cipher `aes-256-gcm` dan `setAAD`; (5) `update` + `final` menghasilkan ciphertext; (6) ambil tag dengan `getAuthTag()`; (7) gabungkan iv+tag+enc lalu base64.
// Efek samping: tidak ada (tidak menyimpan apa pun; penyimpanan dilakukan rute). Kalau diubah: mengubah susunan byte atau AAD membuat data lama tidak bisa didekripsi dan memutus Edge Function yang memakai format sama.
/** AES-256-GCM encrypt a key for one (user, provider) row. */
export function encryptByokKey(plain: string, binding: ByokBinding): string {
  const key = key32()  // kunci AES
  const additional = aad(binding)  // AAD pengikat
  const iv = crypto.randomBytes(IV_LENGTH)  // IV acak 12 byte, baru tiap enkripsi
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })  // cipher AES-256-GCM dengan tag 16 byte
  cipher.setAAD(additional)  // ikat AAD
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])  // enkripsi, lalu `final`
  const tag = cipher.getAuthTag()  // tag autentikasi
  return Buffer.concat([iv, tag, enc]).toString('base64')  // gabungkan IV + tag + ciphertext, lalu kodekan base64
}

// decryptByokKey: kebalikan `encryptByokKey`.
//
// Parameter: `b64` (teks base64 dari database), `binding`. Nilai kembali: kunci asli (teks). Melempar galat bila rahasia/pengguna/penyedia berbeda atau teks diubah.
// Langkah: (1) kunci dan AAD; (2) dekode base64 ke Buffer (bukan string menjadi kosong); (3) panjang minimal iv+tag (28 byte) atau galat "malformed"; (4) potong `iv`, `tag`, `enc` dengan `subarray`;
// (5) buat decipher, `setAAD`, `setAuthTag`, lalu `update` + `final` (final melempar bila tag tidak cocok); (6) semua kegagalan dekripsi diseragamkan menjadi satu pesan tetap `byok decryption failed`.
// Kalau diubah: bila `setAuthTag` dibuang, keaslian data tidak diperiksa dan modifikasi tidak terdeteksi.
/** Reverse of encryptByokKey. Throws when the secret, the user or the provider differ or the text was altered. */
export function decryptByokKey(b64: string, binding: ByokBinding): string {
  const key = key32()  // kunci AES
  const additional = aad(binding)  // AAD pengikat
  // `typeof b64 === 'string' ? b64 : ''`: masukan non-string diperlakukan kosong (lalu ditolak oleh cek panjang).
  const buf = Buffer.from(typeof b64 === 'string' ? b64 : '', 'base64')
  if (buf.length < IV_LENGTH + TAG_LENGTH) throw new Error('byok ciphertext is malformed')  // terlalu pendek untuk memuat IV dan tag: rusak
  const iv = buf.subarray(0, IV_LENGTH)  // IV dari 12 byte pertama
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH)  // tag dari 16 byte berikutnya
  const enc = buf.subarray(IV_LENGTH + TAG_LENGTH)  // ciphertext sisanya
  try {  // coba dekripsi
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LENGTH })  // decipher AES-256-GCM
    decipher.setAAD(additional)  // pasang AAD yang sama
    decipher.setAuthTag(tag)  // pasang tag untuk verifikasi
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')  // dekripsi; `final` melempar bila tag, AAD, atau kunci tidak cocok
  // Pesan seragam: sengaja tidak membedakan penyebab (rahasia salah, data diubah, pengikat salah) agar tidak membocorkan informasi kepada penyerang.
  } catch {
    // Node's own message is fine, but a fixed text keeps the failure uniform for every cause.
    throw new Error('byok decryption failed')  // galat seragam
  }
}
