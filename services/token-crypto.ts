/**
 * ============================================================================
 * services/token-crypto.ts : enkripsi token OAuth (Gmail) dan tanda-tangan `state` OAuth
 * ============================================================================
 *
 * PERAN FILE
 * Dua kegunaan yang memakai kunci rahasia yang sama (env OAUTH_TOKEN_ENCRYPTION_KEY, atau SESSION_ENCRYPTION_KEY
 * bila yang pertama kosong):
 * 1) ENKRIPSI: `encrypt` / `decrypt` (AES-256-GCM) untuk token Google (access_token dan refresh_token Gmail)
 *    sebelum disimpan di `platform_sessions.session_data.encrypted`, serta kode keamanan agen.
 * 2) TANDA TANGAN: `signState` / `verifyState` (HMAC-SHA256) untuk "tiket" dan parameter `state` pada alur
 *    OAuth Google, supaya tidak bisa dipalsukan atau dipakai terlalu lama.
 * Ada pula dua pembantu kecil: `timingSafeStringEqual` (bandingkan string tanpa bocor waktu) dan
 * `hashOAuthNonce` (hash nonce untuk cookie).
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai:
 * - api/routes/oauth.ts (prefix /api/oauth):
 *   - `POST /api/oauth/google/init` dan `GET /api/oauth/google/start?ticket=...`: `signState` menerbitkan tiket
 *     (berlaku 120 detik) dan `state`; `hashOAuthNonce` dipakai untuk cookie nonce; `verifyState` memeriksa tiket di /start.
 *   - `GET /api/oauth/google/callback`: `verifyState` memeriksa `state`, `hashOAuthNonce` + `timingSafeStringEqual`
 *     membandingkan nonce dengan cookie, lalu `encrypt` mengenkripsi token Google sebelum upsert ke `platform_sessions`.
 *   - `GET /api/oauth/status` dan `POST /api/oauth/disconnect`: `decrypt` membaca token yang tersimpan
 *     (status memeriksa refresh_token; disconnect mencabut token di Google).
 * - services/security-code-guard.ts : `encrypt` untuk kode keamanan sekali pakai yang diketik pengguna
 *   (dipakai rute `POST /api/agent/security-code`, lihat file itu).
 * - Pembaca lain: worker/src/lib/crypto.ts (pasangan `decrypt` di worker, memakai format dan penurunan kunci yang
 *   sama). Dipakai worker/src/handlers/emailApply.ts untuk membuka token Gmail saat mengirim lamaran lewat email,
 *   dan worker/src/lib/securityCode.ts untuk membuka kode keamanan.
 * File ini tidak memanggil modul lain.
 *
 * ANALOGI LARAVEL
 * `encrypt`/`decrypt` mirip `Crypt::encryptString` dan `Crypt::decryptString`. `signState`/`verifyState` mirip
 * `URL::signedRoute()` / `hasValidSignature()` Laravel, yaitu data bertanda tangan yang bisa kedaluwarsa.
 *
 * DAFTAR ISI
 * - getKey, getPreviousKeys, deriveKey32, key32 : pengambilan dan penurunan kunci
 * - MIN_GCM_BYTES, decryptWithSecret : bagian dalam dekripsi
 * - encrypt(plain), decrypt(b64) : enkripsi dan dekripsi dengan dukungan rotasi kunci
 * - timingSafeStringEqual(a, b) : perbandingan string tahan serangan waktu
 * - hashOAuthNonce(nonce) : SHA-256 hex
 * - signState(payload), verifyState(state, maxAgeSec) : tanda tangan HMAC dan verifikasinya
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa token disimpan terenkripsi, bukan polos, kalau database sudah dilindungi?
 * J: Token Gmail memberi akses kirim email atas nama pengguna. Bila database bocor (backup, akses admin),
 *    token polos langsung bisa dipakai. Terenkripsi, penyerang juga butuh kunci yang ada di env server.
 * T: Apa itu rotasi kunci (OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS)?
 * J: Kunci baru dipasang di OAUTH_TOKEN_ENCRYPTION_KEY, kunci lama dipindah ke daftar PREVIOUS (dipisah koma).
 *    `decrypt` mencoba kunci utama dulu, lalu kunci lama satu per satu, sehingga token lama tetap terbaca dan
 *    pengguna tidak perlu menyambung ulang. `encrypt` selalu memakai kunci utama.
 * T: Apa bedanya `signState` dan `encrypt`?
 * J: `signState` TIDAK merahasiakan isi (payload hanya di-base64url, siapa pun bisa membacanya); ia hanya
 *    menjamin isi tidak diubah (HMAC). `encrypt` merahasiakan isi. Karena itu isi state tidak boleh memuat rahasia.
 * T: Kenapa membandingkan tanda tangan lewat `timingSafeStringEqual`, bukan `===`?
 * J: `===` berhenti di karakter pertama yang beda sehingga waktu respons bisa membocorkan seberapa dekat tebakan
 *    penyerang. `crypto.timingSafeEqual` memakan waktu tetap.
 */

// Modul kriptografi bawaan Node.js (acak, hash, HMAC, AES-GCM). Tidak perlu instalasi.
import crypto from 'crypto'

/**
 * Read per call, not once at module load: the key is the same for the life of a process, but a test (or a
 * late `dotenv` load) can set it after this module was imported.
 *
 * Kembali   : string kunci; urutan prioritas OAUTH_TOKEN_ENCRYPTION_KEY, lalu SESSION_ENCRYPTION_KEY, lalu ''.
 * Catatan   : berbeda dari session-crypto.ts, di sini TIDAK ada pemeriksaan panjang minimum atau nilai contoh;
 *             kunci pendek atau kunci contoh diterima apa adanya. Pemeriksaan kelayakan kunci hanya ada di
 *             session-crypto.ts untuk SESSION_ENCRYPTION_KEY.
 * Kalau diubah: urutan `||` menentukan kunci mana yang dipakai; mengubahnya membuat token yang sudah tersimpan
 *             tidak terbaca (kecuali kunci lama dipindah ke PREVIOUS).
 */
function getKey(): string {
  // Kunci utama: pakai OAUTH_TOKEN_ENCRYPTION_KEY; bila kosong, pakai SESSION_ENCRYPTION_KEY; bila keduanya kosong, hasilnya teks kosong (artinya "tidak ada kunci", dicek oleh pemanggil).
  return process.env.OAUTH_TOKEN_ENCRYPTION_KEY || process.env.SESSION_ENCRYPTION_KEY || ''
}

/**
 * Daftar kunci lama untuk rotasi, dari env OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS (dipisah koma).
 * Langkah: `split(',')` pecah menjadi larik, `map(trim)` buang spasi, `filter(Boolean)` buang entri kosong.
 */
function getPreviousKeys(): string[] {
  // Ambil daftar kunci lama dari env (dipisah koma); teks kosong bila tidak diisi.
  const raw = process.env.OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS || ''
  // Olah teks mentah menjadi larik kunci.
  return raw
    .split(',')  // pecah di tiap koma
    .map((k) => k.trim())  // buang spasi di pinggir tiap kunci
    .filter(Boolean)  // buang entri kosong (misalnya koma ganda)
}

/**
 * Ubah rahasia berpanjang bebas menjadi kunci AES 32 byte (256 bit) lewat satu kali SHA-256.
 * `digest()` tanpa argumen mengembalikan Buffer biner 32 byte.
 * Catatan: ini penurunan kunci sederhana (satu hash, tanpa salt atau iterasi). Berbeda dari session-crypto.ts
 * yang memakai HKDF dengan salt berlabel. Cukup bila rahasianya acak dan panjang.
 * Kalau diubah: rumus ini harus sama persis dengan pasangannya di worker/src/lib/crypto.ts, kalau tidak worker
 * tidak bisa membuka token yang dienkripsi backend.
 */
function deriveKey32(secret: string): Buffer {
  // Derive a stable 32-byte key from the configured secret (sha256).
  return crypto.createHash('sha256').update(secret).digest()
}

// Kunci AES aktif (dari kunci utama saat ini).
function key32(): Buffer {
  // Kunci AES aktif = turunan 32 byte dari kunci utama saat ini.
  return deriveKey32(getKey())
}

// Ukuran minimum payload terenkripsi: IV 12 byte + tag autentikasi GCM 16 byte (ciphertext boleh kosong).
const MIN_GCM_BYTES = 28 // 12-byte IV + 16-byte GCM auth tag

/**
 * Dekripsi `buf` (format iv|tag|ciphertext) dengan satu rahasia tertentu.
 * Pecahan: `buf.subarray(0, 12)` = IV, `(12, 28)` = tag GCM, `(28)` = ciphertext sampai akhir.
 * `decipher.final()` melempar galat bila tag tidak cocok (kunci salah atau data diubah); pemanggil menangkapnya.
 */
function decryptWithSecret(buf: Buffer, secret: string): string {
  const iv = buf.subarray(0, 12)  // 12 byte pertama = IV (nilai awal acak)
  const tag = buf.subarray(12, 28)  // 16 byte berikutnya = tag autentikasi GCM
  const enc = buf.subarray(28)  // sisanya = ciphertext (data terenkripsi)
  // Siapkan dekripsi AES-256-GCM dengan kunci turunan dari `secret` dan IV tadi.
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey32(secret), iv)
  // Pasang tag autentikasi; bila data diubah orang atau kunci salah, final() di bawah melempar galat.
  decipher.setAuthTag(tag)
  // update() memproses data, final() memverifikasi tag lalu menutup proses; hasilnya digabung.
  const dec = Buffer.concat([decipher.update(enc), decipher.final()])
  // Byte hasil dekripsi diubah menjadi teks UTF-8 (token aslinya).
  return dec.toString('utf8')
}

/**
 * AES-256-GCM encrypt a string. Returns a base64 string bundling iv + tag + ciphertext.
 * Decryptable by the matching worker helper (worker/src/lib/crypto.ts).
 *
 * Parameter : `plain` teks yang dirahasiakan (mis. JSON berisi access_token dan refresh_token Google).
 * Kembali   : base64( iv 12 byte | tag 16 byte | ciphertext ). Berbeda dengan session-crypto.ts, TIDAK ada awalan "v2:".
 * Langkah   : 1) kunci kosong -> lempar Error (tidak ada kunci bawaan);
 *             2) IV acak 12 byte (`crypto.randomBytes`), unik tiap enkripsi;
 *             3) `createCipheriv('aes-256-gcm', kunci32, iv)`, `update` + `final` menghasilkan ciphertext;
 *             4) `getAuthTag()` mengambil tag; gabungkan iv + tag + ciphertext lalu ubah ke base64.
 * Efek samping: tidak ada. Hasil sengaja berbeda setiap panggilan walau `plain` sama (IV acak).
 * Kalau diubah: urutan iv|tag|ciphertext harus tetap, karena decrypt (backend dan worker) memotong byte 0-12,
 *             12-28, dan 28+.
 */
export function encrypt(plain: string): string {
  // Tanpa kunci tidak ada yang bisa dienkripsi: lempar galat jelas (lebih aman gagal daripada menyimpan token apa adanya).
  if (!getKey()) throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY (or SESSION_ENCRYPTION_KEY) is required to encrypt tokens')
  // IV 12 byte acak baru untuk SETIAP enkripsi; IV yang sama dengan kunci yang sama merusak keamanan GCM.
  const iv = crypto.randomBytes(12)
  // Siapkan sandi AES-256-GCM dengan kunci aktif dan IV tadi.
  const cipher = crypto.createCipheriv('aes-256-gcm', key32(), iv)
  // Enkripsi teks asli menjadi ciphertext.
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  // Ambil tag autentikasi GCM (16 byte) setelah enkripsi selesai; dipakai untuk mendeteksi data yang diubah.
  const tag = cipher.getAuthTag()
  // Gabungkan IV + tag + ciphertext lalu ubah ke base64 agar aman disimpan sebagai teks di database. Urutan ini harus sama dengan yang dibaca decryptWithSecret dan worker.
  return Buffer.concat([iv, tag, enc]).toString('base64')
}

/**
 * Kebalikan `encrypt`: buka string base64 menjadi teks asli, dengan dukungan rotasi kunci.
 *
 * Parameter : `b64` string hasil `encrypt` (dari kolom `session_data.encrypted`).
 * Kembali   : teks asli (mis. string JSON token).
 * Langkah   : 1) kunci utama kosong -> lempar Error;
 *             2) base64-decode; kurang dari 28 byte -> Error 'invalid encrypted token payload';
 *             3) coba kunci utama;
 *             4) bila gagal (tag tidak cocok), coba tiap kunci di OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS;
 *             5) bila semua gagal, lempar galat dari kunci utama (`primaryErr`).
 * Kasus tepi : base64 yang rusak atau bukan hasil encrypt menghasilkan galat; pemanggil di rute membungkus
 *             dengan try/catch (lihat api/routes/oauth.ts).
 * Kalau diubah: menghapus loop fallback membuat token lama tak terbaca begitu kunci diganti (pengguna harus
 *             menyambung ulang Gmail).
 */
export function decrypt(b64: string): string {
  // Kunci utama saat ini.
  const primary = getKey()
  // Tanpa kunci tidak bisa mendekripsi: lempar galat.
  if (!primary) throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY (or SESSION_ENCRYPTION_KEY) is required to decrypt tokens')
  // Ubah teks base64 kembali menjadi byte.
  const buf = Buffer.from(b64, 'base64')
  // Payload kurang dari 28 byte tidak mungkin memuat IV + tag: jelas rusak, tolak sebelum mencoba dekripsi.
  if (buf.length < MIN_GCM_BYTES) throw new Error('invalid encrypted token payload')
  // Coba dulu dengan kunci utama.
  try {
    // Berhasil: kembalikan token asli.
    return decryptWithSecret(buf, primary)
  } catch (primaryErr) {  // kunci utama gagal (kunci sudah dirotasi atau data rusak)
    // BS-U4-05: dukungan rotasi kunci tanpa memutus sesi aktif melalui OAUTH_TOKEN_ENCRYPTION_KEY_PREVIOUS.
    for (const fallback of getPreviousKeys()) {
      try {  // coba satu kunci lama
        // Berhasil dengan kunci lama: kembalikan token asli.
        return decryptWithSecret(buf, fallback)
      } catch {  // kunci lama ini juga gagal
        // coba kunci cadangan berikutnya
      }
    }
    // Semua kunci gagal: lempar galat dari kunci utama (data rusak atau kunci salah).
    throw primaryErr
  }
}

/**
 * Perbandingan string konstan waktu (mengembalikan false lebih dulu jika panjang UTF-8 berbeda).
 *
 * Parameter : `a`, `b` nilai apa saja; bila salah satunya bukan string -> false.
 * Kembali   : true bila isi byte-nya sama persis.
 * Catatan   : `crypto.timingSafeEqual` mensyaratkan panjang buffer sama, makanya panjang dicek lebih dulu
 *             (pengecekan panjang sendiri tidak konstan waktu, tetapi panjang tanda tangan memang tidak rahasia).
 * Kalau diubah: mengganti dengan `a === b` membuka celah serangan pengukuran waktu pada tanda tangan state.
 */
export function timingSafeStringEqual(a: unknown, b: unknown): boolean {
  // Hanya teks yang dibandingkan; nilai lain (angka, null, objek) langsung dianggap tidak sama.
  if (typeof a !== 'string' || typeof b !== 'string') return false
  // Ubah kedua teks menjadi byte UTF-8 agar bisa dibandingkan oleh crypto.
  const ba = Buffer.from(a, 'utf8')
  // Sama seperti di atas, untuk teks kedua.
  const bb = Buffer.from(b, 'utf8')
  // Panjang harus sama dulu (timingSafeEqual melempar galat bila panjang berbeda), baru dibandingkan dalam waktu tetap sehingga penyerang tak bisa menebak isi dari lamanya respons.
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

/**
 * Hash SHA-256 dari nonce OAuth untuk disimpan di cookie HttpOnly (bukan nonce mentah).
 *
 * Alur: nonce mentah dimasukkan ke `state` yang dikirim lewat Google; hash-nya disimpan di cookie browser.
 * Saat callback, backend meng-hash nonce dari `state` dan membandingkannya dengan cookie. Itu membuktikan
 * browser yang kembali dari Google adalah browser yang memulai alur (anti CSRF / session fixation).
 * Kembali: string heksadesimal 64 karakter.
 */
export function hashOAuthNonce(nonce: string): string {
  // Hash satu arah SHA-256 dari nonce, ditulis heksadesimal (64 karakter); nonce asli tak bisa dipulihkan dari hasilnya.
  return crypto.createHash('sha256').update(nonce, 'utf8').digest('hex')
}

/**
 * HMAC-sign a short JSON state payload (used for OAuth `state`).
 *
 * Parameter : `payload` objek kecil (mis. `{ uid, nonce, exp }`).
 * Kembali   : "<body>.<tanda_tangan>" dengan keduanya base64url (base64 aman untuk URL: tanpa +, /, =).
 * Langkah   : 1) kunci kosong -> Error;
 *             2) `JSON.stringify(payload)` lalu base64url menjadi `body`;
 *             3) `createHmac('sha256', kunci).update(body).digest('base64url')` menjadi `sig`;
 *             4) gabungkan dengan titik.
 * Catatan   : isi `body` TERBACA siapa saja (hanya di-encode, tidak dienkripsi). Jangan taruh rahasia.
 *             Kunci HMAC memakai string kunci mentah, bukan hasil deriveKey32.
 * Kalau diubah: format "body.sig" harus tetap agar verifyState bisa memecahnya dengan split('.').
 */
export function signState(payload: object): string {
  // Tanpa kunci tidak bisa menandatangani state: lempar galat.
  if (!getKey()) throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY (or SESSION_ENCRYPTION_KEY) is required to sign OAuth state')
  // Payload diubah ke JSON lalu base64url (base64 yang aman dipakai di URL).
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  // Tanda tangan HMAC-SHA256 atas isi payload memakai kunci utama, juga base64url. Tanpa kunci, state tak bisa dipalsukan.
  const sig = crypto.createHmac('sha256', getKey()).update(body).digest('base64url')
  // Format hasil: isi.tandatangan (dua bagian dipisah titik).
  return `${body}.${sig}`
}

/**
 * Periksa tanda tangan dan masa berlaku `state`/tiket hasil `signState`, lalu kembalikan payload-nya.
 *
 * Parameter : `state` string "body.sig"; `maxAgeSec` umur maksimum (detik) untuk payload yang memakai `iat`
 *             (bawaan 600). `<T = any>` = generics dengan nilai bawaan: pemanggil boleh menyebut tipe payload,
 *             mis. `verifyState<{ uid?: unknown; nonce?: unknown }>(state)`.
 * Kembali   : payload bertipe T. Bila tidak sah, MELEMPAR Error (pesan: 'malformed state', 'invalid state
 *             signature', atau 'state expired'). Pemanggil menangkap dan menjawab `invalid_state`.
 * Langkah   : 1) kunci kosong -> Error; `state` harus string;
 *             2) pecah di titik, harus tepat dua bagian tak kosong;
 *             3) hitung ulang HMAC dari `body`, bandingkan dengan `sig` secara konstan waktu;
 *             4) decode `body` menjadi objek, harus objek;
 *             5) bila ada `exp` (angka, epoch milidetik) dan sekarang melewatinya -> kedaluwarsa;
 *             6) bila TIDAK ada `exp` tetapi ada `iat` (waktu terbit), kedaluwarsa bila lebih tua dari `maxAgeSec`.
 * Kasus tepi : payload tanpa `exp` maupun `iat` tidak pernah kedaluwarsa. Di api/routes/oauth.ts semua payload
 *             yang diterbitkan memuat `exp`, jadi `maxAgeSec` praktis tidak terpakai di sana.
 * Kalau diubah: menghapus pengecekan tanda tangan membuat siapa pun bisa membuat `state` palsu dengan `uid`
 *             korban (menyambungkan Gmail penyerang ke akun korban); menghapus `exp` membuat tiket bisa dipakai ulang.
 */
export function verifyState<T = any>(state: string, maxAgeSec = 600): T {
  // Tanpa kunci tidak bisa memverifikasi: lempar galat.
  if (!getKey()) throw new Error('OAUTH_TOKEN_ENCRYPTION_KEY (or SESSION_ENCRYPTION_KEY) is required to verify OAuth state')
  // state harus berupa teks.
  if (typeof state !== 'string') throw new Error('malformed state')
  // Pecah di tanda titik; harus tepat dua bagian.
  const parts = state.split('.')
  // Bukan dua bagian, atau ada bagian kosong: salah format.
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error('malformed state')
  // Destructuring larik: `body` = bagian isi, `sig` = bagian tanda tangan.
  const [body, sig] = parts
  // Hitung ulang tanda tangan dari isi yang diterima.
  const expected = crypto.createHmac('sha256', getKey()).update(body).digest('base64url')
  // Bandingkan dengan tanda tangan kiriman lewat perbandingan waktu-tetap; beda berarti state dipalsukan atau kunci berubah.
  if (!timingSafeStringEqual(sig, expected)) throw new Error('invalid state signature')
  // Tanda tangan cocok: baru isi di-decode dari base64url lalu diurai sebagai JSON.
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as any
  // Hasil bukan objek: salah format.
  if (!payload || typeof payload !== 'object') throw new Error('malformed state')
  // exp = waktu kedaluwarsa (milidetik sejak epoch) yang ditulis pembuat state; sudah lewat berarti kedaluwarsa.
  if (typeof payload.exp === 'number' && Date.now() > payload.exp) throw new Error('state expired')
  // Tanpa exp, pakai iat (waktu dibuat): umur lebih dari maxAgeSec detik (bawaan 600 = 10 menit) berarti kedaluwarsa.
  if (payload.exp === undefined && typeof payload.iat === 'number' && Date.now() - payload.iat > maxAgeSec * 1000) {
    // Kedaluwarsa: tolak.
    throw new Error('state expired')
  }
  // State sah: kembalikan isi payload bertipe T.
  return payload as T
}
