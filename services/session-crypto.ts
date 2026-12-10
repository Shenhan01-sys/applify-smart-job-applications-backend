/**
 * ============================================================================
 * services/session-crypto.ts : enkripsi dan dekripsi sesi platform (cookie login)
 * ============================================================================
 *
 * PERAN FILE
 * Pengguna dapat menyerahkan "sesi" login portal kerja (terutama cookie LinkedIn `li_at`) supaya otomasi
 * bisa bertindak atas namanya. Cookie semacam itu sama berharganya dengan password, jadi tidak boleh
 * disimpan polos di database. File ini mengenkripsinya (AES-256-GCM) sebelum masuk tabel
 * `platform_sessions` dan mendekripsinya saat dibutuhkan. File ini juga mengecek apakah kunci enkripsi
 * (env SESSION_ENCRYPTION_KEY) layak dipakai, dan menolak bekerja bila tidak ("fail closed").
 *
 * POSISI DI ALUR APPLIFY
 * Pemakai:
 * - api/index.ts : saat server start memanggil `sessionKeyProblem()` dan mencatat galat bila kunci tidak
 *   layak (server tetap hidup agar fitur lain tidak mati).
 * - api/routes/sessions.ts : `POST /api/sessions/:platform` memanggil `sessionKeyProblem()` lalu
 *   `encryptSession(session_data)` dan menyimpan hasilnya ke `platform_sessions.session_data.encrypted`.
 *   Rute lain di file itu (`GET /api/sessions/`, `DELETE /api/sessions/:platform`) tidak mendekripsi.
 * - api/routes/linkedin-session.ts : `POST /api/linkedin/import` memeriksa kunci dengan `sessionKeyProblem()`
 *   lalu meneruskan penyimpanan ke `POST /api/sessions/linkedin` (jadi enkripsinya terjadi di rute sessions);
 *   `POST /api/linkedin/verify` membaca sesi lewat services/session-manager.service.ts (yang memanggil
 *   `decryptSession`) dan menangkap `SessionKeyConfigError` menjadi jawaban 503.
 * - services/session-manager.service.ts : `decryptSession`.
 * - services/extension-token.ts : memakai `requireSessionKey` sebagai kunci cadangan penanda-tangan token
 *   ekstensi bila EXTENSION_TOKEN_SECRET tidak diisi (jadi kunci yang sama punya dua kegunaan, namun dipisah
 *   dengan HKDF yang diberi label berbeda; lihat `aesKey` di bawah).
 * Hasil pencarian di folder worker/ tidak menemukan pemakai fungsi-fungsi ini: pembaca sesi terenkripsi ada di backend.
 * Kunci token Gmail (OAuth) berbeda dan ada di services/token-crypto.ts.
 *
 * ANALOGI LARAVEL
 * Mirip `Crypt::encryptString()` / `Crypt::decryptString()` Laravel yang memakai APP_KEY. Bedanya: di Laravel
 * APP_KEY dibuat `php artisan key:generate`, di sini kunci diisi manual di env dan HARUS diperiksa kelayakannya.
 * Kolom `session_data` bertipe JSON (jsonb) di Postgres, isinya `{ "encrypted": "v2:..." }`.
 *
 * DAFTAR ISI
 * - SESSION_KEY_ENV, MIN_SESSION_KEY_LENGTH, V2_PREFIX : konstanta nama env, panjang minimum, awalan format
 * - PLACEHOLDER_PATTERNS : daftar regex penanda kunci contoh
 * - SessionKeyConfigError, SessionDecryptError : dua kelas galat
 * - HOWTO : kalimat petunjuk memperbaiki kunci
 * - sessionKeyProblem(env) : penjelasan masalah kunci atau null
 * - requireSessionKey(env) : ambil kunci sah atau lempar galat
 * - aesKey(secret) : turunkan kunci AES 32 byte dari rahasia (HKDF)
 * - encryptSession(data, env) : objek -> string "v2:..."
 * - decryptSession(stored, env) : string -> objek (mendukung format lama CryptoJS)
 *
 * PERTANYAAN PENGUJI YANG MUNGKIN MUNCUL
 * T: Kenapa AES-256-GCM, bukan AES-CBC?
 * J: GCM adalah mode "authenticated encryption": selain merahasiakan isi, ia menghasilkan "tag" 16 byte yang
 *    membuktikan data tidak diubah. Data yang diutak-atik atau dikunci dengan kunci lain gagal didekripsi
 *    (`decipher.final()` melempar galat), bukan menghasilkan sampah diam-diam.
 * T: Apa itu IV dan kenapa acak tiap kali?
 * J: IV (initialization vector, 12 byte untuk GCM) membuat dua enkripsi dari data yang sama menghasilkan
 *    ciphertext berbeda. Dibuat dengan `crypto.randomBytes(12)` setiap enkripsi dan disimpan di depan hasil.
 *    Memakai IV yang sama dengan kunci yang sama pada GCM adalah kesalahan fatal, jadi tidak boleh tetap.
 * T: Bagaimana kalau SESSION_ENCRYPTION_KEY kosong atau kunci contoh?
 * J: `sessionKeyProblem` mengembalikan penjelasan, `requireSessionKey` melempar SessionKeyConfigError, dan rute
 *    menjawab 503 `session_encryption_not_configured`. Dulu ada kunci bawaan di kode (temuan penguji no. 12 di
 *    komentar lama); sekarang tidak ada kunci bawaan sama sekali.
 * T: Apa isi string yang tersimpan?
 * J: "v2:" + base64( iv 12 byte | tag 16 byte | ciphertext ). Panjang minimum 12 + 16 + 1 byte.
 */

// `crypto` = modul kriptografi bawaan Node.js (tanpa instalasi): acak, HKDF, AES-GCM.
import crypto from 'crypto'
// `crypto-js` = pustaka kriptografi JavaScript pihak ketiga. Di sini hanya dipakai MEMBACA format lama
// (sebelum "v2"): `CryptoJS.AES.decrypt(...)`. Format lama tidak pernah ditulis lagi.
import CryptoJS from 'crypto-js'

/**
 * Enkripsi sesi platform (platform_sessions.session_data.encrypted), mis. cookie LinkedIn `li_at`.
 *
 * Gagal tertutup (fail closed): kunci hanya dibaca dari SESSION_ENCRYPTION_KEY dan TIDAK ADA kunci bawaan.
 * Kunci yang kosong, kurang dari 32 karakter, atau masih berupa contoh dari .env.example (yang tertulis di kode
 * publik) ditolak: sesi tidak disimpan dan tidak dibaca sampai kunci diperbaiki. Sebelumnya, tanpa env var,
 * sesi dienkripsi dengan kunci bawaan yang tertulis di kode (temuan penguji no. 12).
 *
 * Format baru "v2:<base64(iv 12 | tag 16 | ciphertext)>": AES-256-GCM, kunci turunan HKDF-SHA256 dari
 * SESSION_ENCRYPTION_KEY (terpisah dari kunci token Gmail di token-crypto.ts). Format lama (CryptoJS, sandi
 * dengan EVP_BytesToKey) tetap bisa DIBACA bila dienkripsi dengan kunci yang sama dengan yang sedang
 * dikonfigurasi, tetapi tidak pernah ditulis lagi. Sesi lama yang dienkripsi dengan kunci bawaan lama tidak
 * dapat dibaca lagi, jadi pengguna perlu mengimpor ulang sesinya.
 *
 * Kunci tidak pernah dicetak, termasuk di pesan galat dan log.
 */

/** Nama variabel env yang menyimpan kunci enkripsi sesi. Hanya NAMA-nya yang ada di kode, nilainya di env. */
export const SESSION_KEY_ENV = 'SESSION_ENCRYPTION_KEY'
/**
 * Panjang minimum kunci (32 karakter). Kunci pendek mudah ditebak.
 * Kalau diubah: menurunkan angka ini melonggarkan syarat kunci; kunci sepanjang 16 karakter akan lolos.
 */
export const MIN_SESSION_KEY_LENGTH = 32
// Awalan penanda format. Hasil enkripsi baru selalu diawali "v2:" supaya decryptSession tahu cara membacanya
// (tanpa awalan ini dianggap format lama CryptoJS).
const V2_PREFIX = 'v2:'

/**
 * Nilai contoh di .env.example, aws-bootstrap.sh, dan aws-userdata.sh: publik, jadi sama saja dengan tanpa kunci.
 *
 * Daftar regex (pola teks) yang mengenali kunci contoh. Satu per satu:
 *   /change[-_ ]?me/i                          "change-me", "change_me", "change me", atau "changeme"
 *                                              (`[-_ ]?` = satu karakter pemisah, boleh tidak ada;
 *                                              flag `i` = tak peduli huruf besar/kecil)
 *   /your[-_ ](\d+[-_ ])?(char|secret|key|encryption)/i
 *                                              "your-secret...", "your_key...", atau "your-32-char..."
 *                                              (`(\d+[-_ ])?` = angka opsional seperti "32-")
 *   /encryption-key-here/i                     frasa literal "encryption-key-here"
 *   /^applify-default-key/i                    diawali "applify-default-key" (kunci bawaan lama; `^` = awal teks)
 * Kalau diubah: menambah pola menolak lebih banyak contoh; salah pola (mis. terlalu umum) bisa menolak kunci
 * asli yang kebetulan memuat kata itu.
 */
const PLACEHOLDER_PATTERNS = [/change[-_ ]?me/i, /your[-_ ](\d+[-_ ])?(char|secret|key|encryption)/i, /encryption-key-here/i, /^applify-default-key/i]

/**
 * Galat konfigurasi: kunci enkripsi tidak ada atau tidak layak. Rute menangkapnya dan menjawab 503
 * dengan `code` ini. `readonly code = ...` adalah properti tetap pada tiap objek galat.
 * `extends Error` = kelas galat khusus (padanan class exception kustom di PHP/Laravel).
 */
export class SessionKeyConfigError extends Error {
  readonly code = 'session_encryption_not_configured'  // kode galat tetap, dipakai pemanggil untuk membedakan jenis masalah
  // Konstruktor: menerima pesan galat.
  constructor(message: string) {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'SessionKeyConfigError'  // nama galat = nama class, supaya log mudah dibaca
  }
}

/**
 * Galat saat data tersimpan tidak bisa dibuka: kosong, rusak, diubah, atau dienkripsi dengan kunci lain.
 * Pemanggil (session-manager) menangkapnya dan menganggap sesi "tidak ada" sehingga pengguna diminta
 * mengimpor ulang sesinya.
 */
export class SessionDecryptError extends Error {
  readonly code = 'session_undecryptable'  // kode galat tetap untuk sesi yang tidak bisa didekripsi
  // Konstruktor: menerima pesan galat.
  constructor(message: string) {
    super(message)  // teruskan pesan ke class Error bawaan
    this.name = 'SessionDecryptError'  // nama galat = nama class
  }
}

// Alias tipe: kamus string ke string atau undefined (bentuk `process.env`); parameter env dibuat bisa diganti
// agar tes bisa menyuntikkan kunci buatan tanpa mengubah env proses.
type Env = Record<string, string | undefined>

// Kalimat petunjuk (dalam bahasa Indonesia) yang ditempel di setiap pesan masalah kunci. Berisi perintah
// pembuat kunci acak; bukan rahasia.
const HOWTO = 'Buat kunci acak dengan `openssl rand -base64 32`, isi SESSION_ENCRYPTION_KEY di .env backend, lalu jalankan ulang server.'

/**
 * Penjelasan masalah konfigurasi kunci, atau null bila kunci layak dipakai. Tidak memuat nilai kunci.
 *
 * Parameter : `env` kamus env, bawaan `process.env`.
 * Kembali   : `string` (penjelasan masalah, siap ditampilkan) atau `null` bila kunci layak.
 * Langkah   : 1) baca kunci dan `trim()`;
 *             2) kosong -> masalah "belum diisi";
 *             3) kurang dari 32 karakter -> masalah "terlalu pendek";
 *             4) cocok salah satu PLACEHOLDER_PATTERNS (`.some(...)` = benar bila minimal satu cocok) -> masalah
 *                "masih nilai contoh";
 *             5) selain itu null.
 * Efek samping: tidak ada. Nilai kunci tidak pernah dimasukkan ke pesan.
 * Kalau diubah: bila dihapus, server menerima kunci kosong/pendek dan sesi dienkripsi dengan rahasia lemah.
 */
export function sessionKeyProblem(env: Env = process.env): string | null {
  // Ambil nilai kunci dari env lalu buang spasi pinggir; undefined menjadi teks kosong lewat `??`.
  const key = (env[SESSION_KEY_ENV] ?? '').trim()
  // Kosong: kunci belum diisi; kembalikan pesan masalah (fungsi ini tidak melempar, pemanggil yang memutuskan).
  if (!key) return `${SESSION_KEY_ENV} belum diisi. Sesi platform tidak disimpan atau dibaca tanpa kunci. ${HOWTO}`
  // Terlalu pendek (di bawah MIN_SESSION_KEY_LENGTH, yaitu 32 karakter): kunci lemah mudah ditebak, tolak.
  if (key.length < MIN_SESSION_KEY_LENGTH) {
    // Pesan masalah untuk kunci yang terlalu pendek.
    return `${SESSION_KEY_ENV} kurang dari ${MIN_SESSION_KEY_LENGTH} karakter. Sesi platform tidak disimpan atau dibaca dengan kunci sependek itu. ${HOWTO}`
  }
  // Kunci sama dengan nilai contoh dari .env.example (yang terbuka di kode publik): tolak.
  if (PLACEHOLDER_PATTERNS.some((p) => p.test(key))) {
    // Pesan masalah untuk nilai contoh.
    return `${SESSION_KEY_ENV} masih berisi nilai contoh dari .env.example, yang tertulis di kode publik. Sesi platform tidak disimpan atau dibaca dengan kunci itu. ${HOWTO}`
  }
  // Lolos semua pemeriksaan: tidak ada masalah (null).
  return null
}

/**
 * Kunci yang sah, atau SessionKeyConfigError.
 *
 * Kembali   : string kunci (sudah di-trim).
 * Langkah   : panggil sessionKeyProblem; bila ada masalah lempar SessionKeyConfigError dengan pesannya.
 * Catatan   : `(env[...] as string)` = pengecoran tipe; aman karena sessionKeyProblem sudah memastikan nilai ada.
 */
export function requireSessionKey(env: Env = process.env): string {
  // Cek dulu apakah kunci bermasalah.
  const problem = sessionKeyProblem(env)
  // Ada masalah: lempar SessionKeyConfigError agar penyimpanan atau pembacaan sesi berhenti dengan pesan jelas.
  if (problem) throw new SessionKeyConfigError(problem)
  // Aman: kembalikan kunci yang sudah dibersihkan dari spasi pinggir. `as string` meyakinkan TypeScript bahwa nilainya pasti ada (sudah dipastikan oleh pemeriksaan di atas).
  return (env[SESSION_KEY_ENV] as string).trim()
}

/**
 * Turunkan kunci AES 32 byte dari rahasia lewat HKDF-SHA256.
 *
 * HKDF (HMAC-based Key Derivation Function) = cara baku mengubah rahasia menjadi kunci dengan panjang pas dan
 * "diberi label". Parameter `salt` dan `info` memisahkan kegunaan: di extension-token.ts rahasia yang sama bisa
 * dipakai lagi, tetapi dengan salt/info berbeda sehingga kunci turunannya lain. `32` = panjang kunci (byte) untuk
 * AES-256. `crypto.hkdfSync` mengembalikan ArrayBuffer, lalu dibungkus `Buffer.from`.
 * Kalau diubah: mengganti label (salt/info) membuat semua sesi lama tidak bisa dibuka (kunci turunan berbeda).
 */
function aesKey(secret: string): Buffer {
  // HKDF-SHA256 menurunkan kunci AES 32 byte (256 bit) dari rahasia: garam dan info berupa teks tetap khusus aplikasi ini; hasilnya dibungkus Buffer supaya bisa dipakai crypto.
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from('applify/platform-sessions/salt'), Buffer.from('applify/platform-sessions/aes-256-gcm/v2'), 32),
  )
}

/**
 * Enkripsi data sesi (objek apa pun yang bisa di-JSON) ke string v2. Melempar SessionKeyConfigError tanpa kunci sah.
 *
 * Parameter : `data` objek sesi (mis. `{ cookies, userAgent, importedAt }`); `env` untuk tes.
 * Kembali   : string "v2:" + base64(iv | tag | ciphertext).
 * Langkah   : 1) ambil kunci sah (bisa melempar);
 *             2) `JSON.stringify(data)` mengubah objek jadi teks; hasil `undefined` (mis. fungsi/undefined) ditolak;
 *             3) buat IV acak 12 byte;
 *             4) `createCipheriv('aes-256-gcm', kunci, iv)` membuat enkripsi; `update` memproses data dan
 *                `final` menutup blok;
 *             5) ambil `getAuthTag()` (16 byte, stempel keaslian GCM) dan gabungkan iv + tag + ciphertext;
 *             6) ubah ke base64 dan beri awalan "v2:".
 * Efek samping: tidak ada (hanya menghitung). Pemanggil yang menyimpan ke database (api/routes/sessions.ts).
 * Kalau diubah: urutan gabungan iv|tag|ciphertext harus cocok dengan decryptSession (offset 0-12, 12-28, 28+);
 *             mengubah salah satu saja membuat sesi tersimpan tidak bisa dibaca.
 */
export function encryptSession(data: unknown, env: Env = process.env): string {
  // Ambil kunci yang sah (lempar galat bila bermasalah).
  const secret = requireSessionKey(env)
  // Ubah data sesi (cookie dan sejenisnya) menjadi teks JSON.
  const plain = JSON.stringify(data)
  // JSON.stringify memberi undefined untuk nilai yang tak bisa diserialisasi (fungsi, undefined): tolak dengan TypeError.
  if (plain === undefined) throw new TypeError('session data must be JSON-serialisable')
  // IV 12 byte acak baru tiap enkripsi.
  const iv = crypto.randomBytes(12)
  // Sandi AES-256-GCM dengan kunci turunan HKDF.
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey(secret), iv)
  // Enkripsi teks JSON menjadi ciphertext.
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  // Hasil: awalan "v2:" + base64(IV + tag 16 byte + ciphertext).
  return V2_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64')
}

/**
 * Baca string terenkripsi. Melempar SessionKeyConfigError tanpa kunci sah, dan SessionDecryptError bila data
 * rusak, diubah, atau dienkripsi dengan kunci lain (termasuk kunci bawaan lama).
 *
 * Parameter : `stored` nilai yang tersimpan di `session_data.encrypted` (bisa apa saja, karena dari database).
 * Kembali   : objek hasil `JSON.parse` (bertipe `any`; pemanggil yang tahu bentuknya).
 * Langkah   : 1) ambil kunci sah (SessionKeyConfigError dilempar APA ADANYA, tidak dibungkus);
 *             2) bila `stored` bukan string atau kosong -> SessionDecryptError;
 *             3) di dalam `try`: bila diawali "v2:", buang awalan, base64-decode ke Buffer, pastikan minimal
 *                29 byte (12 + 16 + 1), pecah: iv = byte 0-11, tag = byte 12-27, ciphertext = byte 28 ke atas;
 *                `setAuthTag` lalu `update` + `final` (final melempar bila tag tidak cocok, yaitu data diubah atau kunci salah);
 *             4) bila tanpa awalan, coba format lama lewat CryptoJS dengan kunci yang sedang dikonfigurasi;
 *             5) apa pun galat di blok `try` dibungkus menjadi SessionDecryptError tanpa membocorkan sebab rinci.
 * Efek samping: tidak ada.
 * Kalau diubah: bila `catch` dihapus, galat kriptografi mentah (yang bisa membocorkan detail) naik ke rute.
 */
export function decryptSession(stored: unknown, env: Env = process.env): any {
  // Kunci wajib ada (lempar galat konfigurasi bila tidak).
  const secret = requireSessionKey(env)
  // Nilai tersimpan harus teks tidak kosong; selain itu sesi dianggap kosong atau rusak.
  if (typeof stored !== 'string' || !stored) throw new SessionDecryptError('Sesi tersimpan kosong atau rusak. Impor ulang sesi.')
  // try: galat apa pun di bawah diubah menjadi SessionDecryptError di catch.
  try {
    // Berawalan "v2:": format baru (AES-GCM).
    if (stored.startsWith(V2_PREFIX)) {
      // Buang awalan lalu ubah base64 menjadi byte.
      const buf = Buffer.from(stored.slice(V2_PREFIX.length), 'base64')
      // Minimal 12 (IV) + 16 (tag) + 1 byte ciphertext; kurang dari itu pasti rusak.
      if (buf.length < 12 + 16 + 1) throw new Error('too short')
      // Siapkan dekripsi dengan IV = 12 byte pertama.
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey(secret), buf.subarray(0, 12))
      // Tag autentikasi = byte ke-12 sampai 27.
      decipher.setAuthTag(buf.subarray(12, 28))
      // Dekripsi sisanya (byte ke-28 dan seterusnya), verifikasi tag lewat final(), ubah ke teks, urai JSON, kembalikan.
      return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'))
    }
    // Format lama (CryptoJS). Hanya dengan kunci yang sedang dikonfigurasi; tidak ada kunci bawaan.
    const text = CryptoJS.AES.decrypt(stored, secret).toString(CryptoJS.enc.Utf8)
    // Hasil dekripsi format lama diurai sebagai JSON. Salah kunci menghasilkan teks kosong atau sampah, sehingga JSON.parse melempar galat.
    return JSON.parse(text)
  } catch {  // galat dari jalur v2 maupun jalur lama
    // Semua kegagalan diseragamkan menjadi satu galat tanpa membocorkan detail teknis.
    throw new SessionDecryptError('Sesi tersimpan tidak dapat dibaca dengan kunci saat ini (kunci berubah atau data rusak). Impor ulang sesi.')
  }
}
